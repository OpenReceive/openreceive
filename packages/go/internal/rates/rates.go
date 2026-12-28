// Package rates reads what one bitcoin costs. It keeps one copy of the built-in
// feeds in memory for a minute, asks a second feed when the first fails, and
// gives no price at all rather than an old one.
package rates

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/OpenReceive/openreceive/packages/go/internal/money"
	"github.com/OpenReceive/openreceive/packages/go/internal/redact"
)

const (
	// CacheSeconds is how long a price is used without asking again, and how
	// long both feeds are left alone after they failed.
	CacheSeconds = 60
	// QuoteSeconds is how old a price may be while a newer one is on its way, and
	// how long a quote made from it holds.
	QuoteSeconds = 600
	// skewSeconds forgives a clock that was set back.
	skewSeconds = 5

	primaryTimeout  = 5 * time.Second
	fallbackTimeout = 10 * time.Second
	maxBody         = 1 << 20

	vsCurrencies = "usd,aed,ars,aud,bdt,bhd,bmd,brl,cad,chf,clp,cny,czk,dkk,eur,gbp,gel,hkd,huf,idr,ils,inr,jpy,krw,kwd,lkr,mmk,mxn,myr,ngn,nok,nzd,php,pkr,pln,rub,sar,sek,sgd,thb,try,twd,uah,vnd,zar"
)

// The built-in feeds.
const (
	PrimaryURL  = "https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=" + vsCurrencies
	FallbackURL = "https://openreceive.org/api/v3/simple/price?ids=bitcoin&vs_currencies=" + vsCurrencies
)

var quoted = strings.Split(vsCurrencies, ",")

// IsQuoted reports whether the built-in feeds have a price in this currency.
func IsQuoted(currency string) bool { return slices.Contains(quoted, strings.ToLower(currency)) }

// Price is what one bitcoin costs in one currency, and which feed said so.
type Price struct {
	Value  string
	Source string
}

type snapshot struct {
	prices map[string]string // by lowercase currency
	source string
	at     int64
}

// Feed is the built-in price source. It is safe for concurrent use.
type Feed struct {
	http    *http.Client
	now     func() int64
	sources []source

	mu       sync.Mutex
	current  *snapshot
	failedAt int64
	failure  error
	refresh  chan struct{} // closed when the running refresh is over
}

type source struct {
	name, url string
	timeout   time.Duration
}

// NewFeed makes a feed. Empty URLs mean the built-in ones. It asks nobody
// before the first price is needed.
func NewFeed(client *http.Client, now func() int64, primaryURL, fallbackURL string) *Feed {
	if primaryURL == "" {
		primaryURL = PrimaryURL
	}
	if fallbackURL == "" {
		fallbackURL = FallbackURL
	}
	return &Feed{http: client, now: now, sources: []source{
		{"primary", primaryURL, primaryTimeout},
		{"fallback", fallbackURL, fallbackTimeout},
	}}
}

// Price returns the price of one bitcoin in a currency. One caller refreshes an
// old price; callers that come meanwhile get the old one if it is young enough,
// and otherwise wait for the new one.
func (f *Feed) Price(ctx context.Context, currency string) (Price, error) {
	for {
		now := f.now()
		f.mu.Lock()
		current, running := f.current, f.refresh
		age := int64(QuoteSeconds)
		if current != nil {
			age = ageOf(current.at, now)
		}
		recentlyFailed := f.failure != nil && ageOf(f.failedAt, now) < CacheSeconds
		switch {
		case age < CacheSeconds, age < QuoteSeconds && (running != nil || recentlyFailed):
			f.mu.Unlock()
			return current.price(currency)
		case recentlyFailed:
			defer f.mu.Unlock()
			return Price{}, f.failure
		case running == nil:
			f.refresh = make(chan struct{})
			f.mu.Unlock()
			f.load(ctx, now)
			continue
		}
		f.mu.Unlock()
		select {
		case <-running:
		case <-ctx.Done():
			return Price{}, ctx.Err()
		}
	}
}

// ageOf reads a stamp from the future, beyond a small skew, as very old.
func ageOf(stamp, now int64) int64 {
	age := now - stamp
	if age < -skewSeconds {
		return 1 << 40
	}
	return max(age, 0)
}

func (s *snapshot) price(currency string) (Price, error) {
	value, ok := s.prices[strings.ToLower(currency)]
	if !ok {
		return Price{}, fmt.Errorf("the %s price feed has no price in %s", s.source, currency)
	}
	return Price{Value: value, Source: s.source}, nil
}

// load asks the feeds in turn. It finishes for the callers who wait even when
// the one who started it goes away.
func (f *Feed) load(ctx context.Context, now int64) {
	ctx = context.WithoutCancel(ctx)
	var failures []error
	var loaded *snapshot
	for _, from := range f.sources {
		prices, err := Fetch(ctx, f.http, from.url, from.timeout)
		if err == nil {
			loaded = &snapshot{prices: prices, source: from.name, at: now}
			break
		}
		failures = append(failures, fmt.Errorf("%s: %w", from.name, err))
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if loaded != nil {
		f.current, f.failure = loaded, nil
	} else {
		f.failedAt, f.failure = now, fmt.Errorf("every price feed failed: %w", errors.Join(failures...))
	}
	close(f.refresh)
	f.refresh = nil
}

// Fetch reads one Simple Price endpoint. Prices keep the exact digits they were
// sent with. A currency with an unusable price is left out.
func Fetch(ctx context.Context, client *http.Client, url string, timeout time.Duration) (map[string]string, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, errors.New("the price feed address is not valid")
	}
	request.Header.Set("Accept", "application/json")
	response, err := noRedirects(client).Do(request)
	if err != nil {
		if ctx.Err() != nil {
			return nil, fmt.Errorf("no answer within %s", timeout)
		}
		return nil, errors.New(redact.Line(err.Error()))
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode > 299 {
		return nil, fmt.Errorf("HTTP %d", response.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, maxBody+1))
	if err != nil {
		return nil, fmt.Errorf("the answer was cut off: %s", redact.Line(err.Error()))
	}
	if len(body) > maxBody {
		return nil, errors.New("the answer is too long")
	}
	return parse(body)
}

func noRedirects(client *http.Client) *http.Client {
	plain := http.Client{}
	if client != nil {
		plain = *client
	}
	plain.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return &plain
}

func parse(body []byte) (map[string]string, error) {
	var answer struct {
		Bitcoin map[string]json.RawMessage `json:"bitcoin"`
	}
	if json.Unmarshal(body, &answer) != nil {
		return nil, errors.New("the answer is not a price list")
	}
	prices := map[string]string{}
	for currency, raw := range answer.Bitcoin {
		if value, ok := priceText(raw); ok && len(currency) == 3 {
			prices[strings.ToLower(currency)] = value
		}
	}
	if len(prices) == 0 {
		return nil, errors.New("the answer has no usable bitcoin price")
	}
	return prices, nil
}

func priceText(raw json.RawMessage) (string, bool) {
	var text string
	if json.Unmarshal(raw, &text) != nil {
		var number json.Number
		if json.Unmarshal(raw, &number) != nil {
			return "", false
		}
		var err error
		if text, err = money.PlainDecimal(number.String()); err != nil {
			return "", false
		}
	}
	_, err := money.ParseDecimal(text, "price")
	return text, err == nil
}
