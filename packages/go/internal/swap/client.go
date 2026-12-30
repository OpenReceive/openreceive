package swap

import (
	"bytes"
	"cmp"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"math/big"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/OpenReceive/openreceive/packages/go/internal/generated"
	"github.com/OpenReceive/openreceive/packages/go/internal/money"
	"github.com/OpenReceive/openreceive/packages/go/internal/redact"
)

const (
	requestTime = 10 * time.Second
	maxAnswer   = 4 << 20

	assetsFresh = 24 * 3600
	assetsStale = 48 * 3600
	ratesFresh  = 15

	depositSeconds = 10 * 60
	payoutSeconds  = 15 * 60
	marginSeconds  = 5 * 60

	// InvoiceSeconds is how long an invoice has to live for a provider to pay it
	// after a deposit that came at the last moment.
	InvoiceSeconds = depositSeconds + payoutSeconds + marginSeconds
)

// Client talks to one provider. It is safe for concurrent use.
type Client struct {
	connection Connection
	http       *http.Client
	now        func() int64
	budget     *Budget
	currencies *cache[currencies]
	rates      *cache[map[string]pair]
}

// NewClient makes a client. It calls nobody before it is used.
func NewClient(connection Connection, client *http.Client, now func() int64) *Client {
	plain := http.Client{}
	if client != nil {
		plain = *client
	}
	// The request's signature and key must not follow a redirect.
	plain.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	c := &Client{connection: connection, http: &plain, now: now, budget: NewBudget(LimitsFor(connection.BaseURL), now)}
	c.currencies = &cache[currencies]{now: now, fresh: assetsFresh, stale: assetsStale, fetch: c.fetchCurrencies}
	c.rates = &cache[map[string]pair]{now: now, fresh: ratesFresh, fetch: c.fetchRates}
	return c
}

// Name is the provider's id.
func (c *Client) Name() string { return c.connection.ProviderID }

// CanCreate reports, without asking the provider, whether a new order would be
// held back now.
func (c *Client) CanCreate() error { return c.budget.Available("create") }

// Offer is what the provider says about one asset.
type Offer struct {
	Asset string
	Terms
}

// Offers lists what the provider takes now, in the shared display order.
func (c *Client) Offers(ctx context.Context) ([]Offer, error) {
	known, err := c.currencies.get(ctx)
	if err != nil {
		return nil, err
	}
	rates, err := c.rates.get(ctx)
	if err != nil {
		return nil, err
	}
	var offers []Offer
	for _, asset := range generated.SwapAssets {
		code, ok := known.payIn[asset.PayInAsset]
		if !ok {
			continue
		}
		offer := Offer{Asset: asset.PayInAsset, Terms: Terms{Unavailable: generated.SwapUnavailablePairTemporarilyUnavailable}}
		if rate, ok := rates[pairKey(code, known.lightning)]; ok {
			offer.Terms = rate.limits()
		}
		offers = append(offers, offer)
	}
	return offers, nil
}

// Quote estimates what a payer has to send for an invoice. Creating the order
// fixes it.
func (c *Client) Quote(ctx context.Context, asset string, msats int64) (Terms, error) {
	known, code, err := c.currency(ctx, asset)
	if err != nil {
		return Terms{}, err
	}
	rates, err := c.rates.get(ctx)
	if err != nil {
		return Terms{}, err
	}
	rate, ok := rates[pairKey(code, known.lightning)]
	if !ok {
		return Terms{Unavailable: generated.SwapUnavailablePairTemporarilyUnavailable}, nil
	}
	return rate.quote(msats), nil
}

type orderRequest struct {
	Type      string `json:"type"`
	From      string `json:"fromCcy"`
	To        string `json:"toCcy"`
	Direction string `json:"direction"`
	Amount    string `json:"amount"`
	ToAddress string `json:"toAddress,omitempty"`
}

// Create opens an order that pays a Lightning invoice.
func (c *Client) Create(ctx context.Context, asset, bolt11 string, msats int64) (Order, error) {
	known, code, err := c.currency(ctx, asset)
	if err != nil {
		return Order{}, err
	}
	request := orderRequest{
		Type: "fixed", From: code, To: known.lightning, Direction: "to", ToAddress: bolt11,
		Amount: eightDecimals(big.NewInt((msats + money.MsatsPerSat - 1) / money.MsatsPerSat)),
	}
	data, err := c.post(ctx, "create", request)
	if err != nil {
		return Order{}, err
	}
	order, err := c.order("create", data, Order{PayInAsset: asset})
	if err != nil || order.Fee != nil {
		return order, err
	}
	// The fee only explains the amount, so an order without one is fine.
	request.ToAddress = ""
	if data, err := c.post(ctx, "price", request); err == nil {
		order.Fee = readFee(data)
	}
	return order, nil
}

type tokenRequest struct {
	ID      string `json:"id"`
	Token   string `json:"token"`
	Choice  string `json:"choice,omitempty"`
	Address string `json:"address,omitempty"`
}

// Status returns a saved order as the provider sees it now. What the provider
// leaves out stays as it was saved.
func (c *Client) Status(ctx context.Context, saved Order) (Order, error) {
	data, err := c.post(ctx, "order", tokenRequest{ID: saved.ProviderOrderID, Token: saved.ProviderToken})
	if err != nil {
		return Order{}, err
	}
	if id := readText(at(data, "id")); id != "" && id != saved.ProviderOrderID {
		return Order{}, unreachable("order", "the provider answered about another order")
	}
	return c.order("order", data, saved)
}

// Refund asks for the deposit back.
func (c *Client) Refund(ctx context.Context, saved Order, address string) error {
	_, err := c.post(ctx, "emergency", tokenRequest{ID: saved.ProviderOrderID, Token: saved.ProviderToken, Choice: "REFUND", Address: address})
	return err
}

// post makes one signed call and returns the answer's data.
func (c *Client) post(ctx context.Context, path string, body any) (any, error) {
	if err := c.budget.Reserve(path); err != nil {
		return nil, err
	}
	encoded, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, requestTime)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, c.connection.BaseURL+"api/v2/"+path, bytes.NewReader(encoded))
	if err != nil {
		return nil, refused(path, "the provider's address is not valid")
	}
	signature := hmac.New(sha256.New, []byte(c.connection.secret))
	signature.Write(encoded)
	request.Header.Set("Accept", "application/json")
	request.Header.Set("Content-Type", "application/json; charset=UTF-8")
	request.Header.Set("User-Agent", "openreceive-go")
	request.Header.Set("X-API-KEY", c.connection.key)
	request.Header.Set("X-API-SIGN", hex.EncodeToString(signature.Sum(nil)))
	response, err := c.http.Do(request)
	if err != nil {
		return nil, c.noAnswer(ctx, path, err)
	}
	defer response.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(response.Body, maxAnswer+1))
	if err != nil {
		return nil, c.noAnswer(ctx, path, err)
	}
	var answer struct {
		Code json.Number `json:"code"`
		Msg  any         `json:"msg"`
		Data any         `json:"data"`
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	readable := len(raw) <= maxAnswer && decoder.Decode(&answer) == nil
	words := ""
	if said := readText(answer.Msg); said != "" {
		words = ": " + redact.Line(strings.ReplaceAll(said, c.connection.key, "***"))
	}
	switch status := response.StatusCode; {
	case status == http.StatusTooManyRequests:
		wait := retryAfter(response.Header.Get("Retry-After"), answer.Data)
		c.budget.RateLimited(path, wait)
		return nil, &Error{Kind: RateLimited, Path: path, RetryAfter: wait, Reason: "the provider answered 429 to " + path + words}
	case status >= 500, status >= 200 && status <= 299 && !readable:
		return nil, unreachable(path, "the provider answered %s with HTTP %d and no usable answer%s", path, status, words)
	case status < 200 || status > 299:
		return nil, refused(path, "the provider answered %s with HTTP %d%s", path, status, words)
	case answer.Code != "0":
		return nil, refused(path, "the provider refused %s with code %.20s%s", path, answer.Code, words)
	}
	return answer.Data, nil
}

func (c *Client) noAnswer(ctx context.Context, path string, err error) error {
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return unreachable(path, "the provider did not answer %s in time", path)
	}
	return unreachable(path, "the provider did not answer %s: %s", path, redact.Line(err.Error()))
}

var wholeSeconds = regexp.MustCompile(`^[0-9]{1,9}$`)

// retryAfter is the wait a 429 names, in its header or in its body, or 0.
func retryAfter(header string, data any) int64 {
	if header = strings.TrimSpace(header); wholeSeconds.MatchString(header) {
		seconds, _ := strconv.ParseInt(header, 10, 64)
		return seconds
	}
	fields, _ := data.(map[string]any)
	number, _ := fields["retry_after"].(json.Number)
	if wait := positive(readText(number)); wait != nil {
		if seconds := roundUp(wait); seconds.IsInt64() {
			return seconds.Int64()
		}
	}
	return 0
}

// currencies is how the provider names what OpenReceive knows.
type currencies struct {
	payIn     map[string]string // by asset id
	lightning string
}

func (c *Client) currency(ctx context.Context, asset string) (currencies, string, error) {
	known, err := c.currencies.get(ctx)
	if err != nil {
		return currencies{}, "", err
	}
	code, ok := known.payIn[asset]
	if !ok {
		return currencies{}, "", refused("ccies", "the provider does not take %s now", asset)
	}
	return known, code, nil
}

func (c *Client) fetchCurrencies(ctx context.Context) (currencies, error) {
	data, err := c.post(ctx, "ccies", struct{}{})
	if err != nil {
		return currencies{}, err
	}
	list, ok := data.([]any)
	if fields, isObject := data.(map[string]any); isObject && !ok {
		if list, ok = fields["ccies"].([]any); !ok {
			list, _ = fields["currencies"].([]any)
		}
	}
	found := currencies{payIn: map[string]string{}}
	for _, item := range list {
		row, _ := item.(map[string]any)
		text := func(names ...string) string {
			for _, name := range names {
				if value := readText(row[name]); value != "" {
					return value
				}
			}
			return ""
		}
		code, coin, network := text("code", "ticker"), strings.ToUpper(text("coin", "currency", "symbol")), text("network", "chain", "networkName", "name")
		if code == "" || coin == "" || network == "" {
			continue
		}
		if found.lightning == "" && coin == "BTC" && isLightning(network) && row["send"] != false {
			found.lightning = code
		}
		for _, asset := range generated.SwapAssets {
			if found.payIn[asset.PayInAsset] == "" && coin == asset.Coin && sameNetwork(asset.Network, network) && row["recv"] != false {
				found.payIn[asset.PayInAsset] = code
			}
		}
	}
	if found.lightning == "" {
		return currencies{}, refused("ccies", "the provider lists no BTC Lightning payout")
	}
	return found, nil
}

func (c *Client) fetchRates(ctx context.Context) (map[string]pair, error) {
	known, err := c.currencies.get(ctx)
	if err != nil {
		return nil, err
	}
	wanted := map[string]bool{}
	for _, code := range known.payIn {
		wanted[pairKey(code, known.lightning)] = true
	}
	ctx, cancel := context.WithTimeout(ctx, requestTime)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, c.connection.BaseURL+ratesPath, nil)
	if err != nil {
		return nil, refused("rates", "the provider's address is not valid")
	}
	request.Header.Set("Accept", "application/xml, text/xml, */*")
	request.Header.Set("User-Agent", "openreceive-go")
	response, err := c.http.Do(request)
	if err != nil {
		return nil, c.noAnswer(ctx, "rates", err)
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode > 299 {
		return nil, unreachable("rates", "the provider answered rates with HTTP %d", response.StatusCode)
	}
	rates, items := readRates(io.LimitReader(response.Body, maxRates), wanted)
	if ctx.Err() != nil {
		return nil, unreachable("rates", "the provider did not send its rates in time")
	}
	if items == 0 {
		// A page or an empty answer, whatever its status says. As an error it
		// lets a backup provider stand in; as an empty list it would not.
		return nil, unreachable("rates", "the provider answered rates with no rate in it")
	}
	return rates, nil
}

// order reads a provider's order over the one that was saved.
func (c *Client) order(path string, data any, saved Order) (Order, error) {
	text := func(fields ...string) string { return readText(at(data, fields...)) }
	order := saved
	order.Provider = c.Name()
	order.ProviderOrderID = cmp.Or(text("id"), saved.ProviderOrderID)
	order.ProviderToken = cmp.Or(text("token"), saved.ProviderToken)
	order.DepositAddress = cmp.Or(text("from", "address"), saved.DepositAddress)
	order.DepositAmount = cmp.Or(text("from", "amount"), saved.DepositAmount)
	order.DepositMemo = cmp.Or(text("from", "tag"), saved.DepositMemo)
	order.ExpiresAt = cmp.Or(readSeconds(at(data, "time", "expiration")), saved.ExpiresAt)
	order.DepositTxID = cmp.Or(text("from", "tx", "id"), saved.DepositTxID)
	order.PayoutTxID = cmp.Or(text("to", "tx", "id"), saved.PayoutTxID)
	order.RefundTxID = cmp.Or(text("back", "tx", "id"), text("refund", "tx", "id"), saved.RefundTxID)
	received, returned := text("from", "tx", "amount"), text("back", "amount")
	order.DepositReceivedAmount = cmp.Or(received, saved.DepositReceivedAmount)
	order.RefundAmount = cmp.Or(returned, saved.RefundAmount)
	if fee := readFee(data); fee != nil {
		order.Fee = fee
	}
	for name, value := range map[string]string{
		"id": order.ProviderOrderID, "token": order.ProviderToken, "from.address": order.DepositAddress, "from.amount": order.DepositAmount,
	} {
		if value == "" {
			return Order{}, refused(path, "the provider's order has no %s", name)
		}
	}
	for name, value := range map[string]string{"from.amount": order.DepositAmount, "from.tx.amount": received, "back.amount": returned} {
		if value != "" && !decimalNumber.MatchString(value) {
			return Order{}, refused(path, "the provider's %s is not a decimal amount", name)
		}
	}
	if order.ExpiresAt <= 0 {
		return Order{}, refused(path, "the provider's order has no time.expiration")
	}
	if status := text("status"); status != "" || saved.State == "" {
		emergency := Emergency{Choice: text("emergency", "choice")}
		switch reported := at(data, "emergency", "status").(type) {
		case string:
			emergency.Statuses = []string{reported}
		case []any:
			for _, item := range reported {
				if word, ok := item.(string); ok {
					emergency.Statuses = append(emergency.Statuses, word)
				}
			}
		}
		read := NormalizeStatus(cmp.Or(status, "NEW"), emergency, order.RefundTxID != "")
		order.State, order.Attention, order.AttentionReason = read.State, read.Attention, read.AttentionReason
		if order.RefundReason = read.RefundReason; order.RefundReason == "" && onRefundPath(read.State) {
			order.RefundReason = saved.RefundReason
		}
	}
	switch at(data, "emergency", "repeat") {
	case true, "1", json.Number("1"):
		order.EmergencyRepeat = new(true)
	case false, "0", json.Number("0"):
		order.EmergencyRepeat = new(false)
	}
	return order, nil
}

// readFee is what the provider says both sides are worth in dollars.
func readFee(data any) *Fee {
	sent, received := readText(at(data, "from", "usd")), readText(at(data, "to", "usd"))
	if sent == "" || received == "" {
		return nil
	}
	return &Fee{Currency: "USD", PayInFiat: sent, PayoutFiat: received}
}

// at follows field names into nested objects.
func at(value any, fields ...string) any {
	for _, field := range fields {
		object, _ := value.(map[string]any)
		value = object[field]
	}
	return value
}

// readText reads text, or a number written out in full. Anything else is "".
func readText(value any) string {
	switch typed := value.(type) {
	case string:
		return typed
	case json.Number:
		plain, err := money.PlainDecimal(typed.String())
		if err != nil {
			return ""
		}
		if strings.Contains(plain, ".") {
			plain = strings.TrimRight(strings.TrimRight(plain, "0"), ".")
		}
		return plain
	}
	return ""
}

// readSeconds reads a moment in whole Unix seconds, or 0.
func readSeconds(value any) int64 {
	number := positive(strings.TrimSpace(readText(value)))
	if number == nil || !number.IsInt() || !number.Num().IsInt64() || number.Num().Int64() > generated.MaxAmountMsats {
		return 0
	}
	return number.Num().Int64()
}
