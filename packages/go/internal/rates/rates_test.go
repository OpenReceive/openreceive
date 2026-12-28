package rates

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/OpenReceive/openreceive/packages/go/internal/vectors"
)

type clock struct{ at atomic.Int64 }

func (c *clock) now() int64 { return c.at.Load() }

func server(t *testing.T, answer func(http.ResponseWriter)) (string, *atomic.Int64) {
	t.Helper()
	var calls atomic.Int64
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		answer(w)
	}))
	t.Cleanup(s.Close)
	return s.URL, &calls
}

func says(body string) func(http.ResponseWriter) {
	return func(w http.ResponseWriter) { _, _ = w.Write([]byte(body)) }
}

func broken(w http.ResponseWriter) { w.WriteHeader(http.StatusTooManyRequests) }

func TestPricesKeepTheirExactDigits(t *testing.T) {
	for raw, want := range map[string]string{
		`64250.12`: "64250.12", `"64250.10"`: "64250.10", `6.425e4`: "64250", `1e-7`: "0.0000001",
		`0`: "", `-1`: "", `"1e5"`: "", `null`: "", `true`: "", `1e999999999`: "", `"NaN"`: "",
	} {
		prices, err := parse([]byte(`{"bitcoin":{"usd":` + raw + `,"eur":1}}`))
		if err != nil {
			t.Fatalf("%s: %v", raw, err)
		}
		if prices["usd"] != want {
			t.Errorf("%s was read as %q, want %q", raw, prices["usd"], want)
		}
	}
	for _, body := range []string{``, `[]`, `{}`, `{"bitcoin":{}}`, `{"bitcoin":{"usd":0}}`} {
		if _, err := parse([]byte(body)); err == nil {
			t.Errorf("%q was accepted", body)
		}
	}
}

func TestTheFeedsAreTheOnesEveryEngineUses(t *testing.T) {
	data, err := os.ReadFile(filepath.Join(filepath.Dir(vectors.Path(t)), "data", "rates", "price-sources.json"))
	if err != nil {
		t.Fatal(err)
	}
	for _, url := range []string{PrimaryURL, FallbackURL} {
		if !strings.Contains(string(data), `"`+url+`"`) {
			t.Errorf("%s is not in spec/data/rates/price-sources.json", url)
		}
	}
	if !IsQuoted("USD") || !IsQuoted("zar") || IsQuoted("XXX") {
		t.Error("the list of quoted currencies is wrong")
	}
}

func TestTheFallbackAnswersWhenThePrimaryFails(t *testing.T) {
	primary, _ := server(t, broken)
	fallback, _ := server(t, says(`{"bitcoin":{"usd":50000}}`))
	feed := NewFeed(nil, new(clock).now, primary, fallback)
	price, err := feed.Price(context.Background(), "USD")
	if err != nil || price != (Price{"50000", "fallback"}) {
		t.Fatalf("got %+v, %v", price, err)
	}
	if _, err := feed.Price(context.Background(), "EUR"); err == nil {
		t.Fatal("a missing currency got a price")
	}
}

func TestAPriceIsCachedThenServedWhileItIsYoungEnough(t *testing.T) {
	var down atomic.Bool
	answer := func(w http.ResponseWriter) {
		if down.Load() {
			broken(w)
			return
		}
		says(`{"bitcoin":{"usd":50000}}`)(w)
	}
	primary, calls := server(t, answer)
	fallback, _ := server(t, answer)
	at := new(clock)
	at.at.Store(1000)
	feed := NewFeed(nil, at.now, primary, fallback)
	ask := func() error { _, err := feed.Price(context.Background(), "USD"); return err }
	for range 3 {
		if err := ask(); err != nil {
			t.Fatal(err)
		}
	}
	if calls.Load() != 1 {
		t.Fatalf("a cached price asked the feed %d times", calls.Load())
	}
	down.Store(true)
	at.at.Add(61)
	if err := ask(); err != nil {
		t.Fatalf("a price 61 seconds old was refused: %v", err)
	}
	asked := calls.Load()
	at.at.Add(30)
	if err := ask(); err != nil || calls.Load() != asked {
		t.Fatalf("the failed feed was asked again at once (%v)", err)
	}
	at.at.Add(600)
	if err := ask(); err == nil {
		t.Fatal("a price over ten minutes old was used")
	}
	down.Store(false)
	if err := ask(); err == nil {
		t.Fatal("the feed was asked again before its rest was over")
	}
	at.at.Add(61)
	if err := ask(); err != nil {
		t.Fatalf("the feed did not recover: %v", err)
	}
	at.at.Store(500) // a clock set back must not make the price young for ever
	down.Store(true)
	if err := ask(); err == nil {
		t.Fatal("a price from the future was used")
	}
}

func TestColdCallersShareOneRequest(t *testing.T) {
	release := make(chan struct{})
	primary, calls := server(t, func(w http.ResponseWriter) {
		<-release
		says(`{"bitcoin":{"usd":50000}}`)(w)
	})
	feed := NewFeed(nil, new(clock).now, primary, primary)
	impatient, cancel := context.WithCancel(context.Background())
	var group sync.WaitGroup
	for i := range 20 {
		group.Go(func() {
			ctx := context.Background()
			if i == 0 {
				ctx = impatient
			}
			if _, err := feed.Price(ctx, "USD"); err != nil && i != 0 {
				t.Error(err)
			}
		})
	}
	time.Sleep(20 * time.Millisecond)
	cancel()
	close(release)
	group.Wait()
	if calls.Load() != 1 {
		t.Fatalf("20 callers made %d requests", calls.Load())
	}
}

func TestAnAnswerThatIsTooLongOrARedirectIsRefused(t *testing.T) {
	long, _ := server(t, says(`{"bitcoin":{"usd":50000},"x":"`+strings.Repeat("x", maxBody)+`"}`))
	if _, err := Fetch(context.Background(), nil, long, time.Second); err == nil {
		t.Error("a huge answer was accepted")
	}
	good, calls := server(t, says(`{"bitcoin":{"usd":50000}}`))
	moved, _ := server(t, func(w http.ResponseWriter) {
		w.Header().Set("Location", good)
		w.WriteHeader(http.StatusFound)
	})
	if _, err := Fetch(context.Background(), nil, moved, time.Second); err == nil || calls.Load() != 0 {
		t.Error("a redirect was followed")
	}
	stuck, _ := server(t, func(http.ResponseWriter) { time.Sleep(300 * time.Millisecond) })
	if _, err := Fetch(context.Background(), nil, stuck, 50*time.Millisecond); err == nil {
		t.Error("a silent feed was waited for")
	}
}
