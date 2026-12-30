package integration

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	openreceive "github.com/OpenReceive/openreceive/packages/go"
	"github.com/OpenReceive/openreceive/packages/go/integration/dbtest"
	"github.com/OpenReceive/openreceive/packages/go/openreceivehttp"
	"github.com/OpenReceive/openreceive/packages/go/testkit"
)

// site is a shop behind the HTTP handler.
type site struct {
	*shop
	provider *testkit.SwapProvider
	handler  http.Handler
	asked    []openreceivehttp.Call
	order    openreceivehttp.Order
	orderErr error
	denied   bool
	authErr  error
	log      bytes.Buffer
}

func newSite(t *testing.T, change ...func(*openreceivehttp.Options)) *site {
	t.Helper()
	s := &site{order: openreceivehttp.Order{Amount: openreceive.Fiat("USD", "10.00"), Description: "Two coffees"}}
	s.shop, s.provider = swapShop(t, dbtest.SQLite(t))
	options := openreceivehttp.Options{
		Authorize: func(_ *http.Request, call openreceivehttp.Call) (bool, error) {
			s.asked = append(s.asked, call)
			return !s.denied, s.authErr
		},
		AmountFor: func(context.Context, string) (openreceivehttp.Order, error) { return s.order, s.orderErr },
		Logger:    slog.New(slog.NewTextHandler(&s.log, nil)),
	}
	for _, apply := range change {
		apply(&options)
	}
	handler, err := openreceivehttp.New(s.engine, options)
	if err != nil {
		t.Fatal(err)
	}
	s.handler = handler
	return s
}

func (s *site) do(request *http.Request) (int, map[string]any) {
	s.t.Helper()
	response := httptest.NewRecorder()
	s.handler.ServeHTTP(response, request)
	var body map[string]any
	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
		s.t.Fatalf("%s: %v", response.Body, err)
	}
	if response.Header().Get("X-Request-Id") == "" || response.Header().Get("Content-Type") != "application/json; charset=utf-8" {
		s.t.Errorf("headers %v", response.Header())
	}
	return response.Code, body
}

func (s *site) post(path, body string) (int, map[string]any) {
	s.t.Helper()
	request := httptest.NewRequest(http.MethodPost, "/openreceive"+path, strings.NewReader(body))
	request.Header.Set("Content-Type", "application/json")
	return s.do(request)
}

func (s *site) must(status int, path, body string) map[string]any {
	s.t.Helper()
	got, answer := s.post(path, body)
	if got != status {
		s.t.Fatalf("%s %s: status %d, want %d: %v", path, body, got, status, answer)
	}
	return answer
}

// at reads a value inside decoded JSON.
func at(value any, path ...string) any {
	for _, name := range path {
		object, _ := value.(map[string]any)
		value = object[name]
	}
	return value
}

func TestACheckoutOverHTTP(t *testing.T) {
	t.Parallel()
	s := newSite(t)
	prepared := s.must(200, "/checkouts/prepare", `{"reference":"order"}`)
	if prepared["amount_msats"] != 2e7 || prepared["description"] != "Two coffees" || at(prepared, "fiat_quote", "fiat", "value") != "10.00" || at(prepared, "fiat_quote", "amount_sats") != 2e4 ||
		at(prepared, "fiat_quote", "btc_fiat_price") != "50000.00" || at(prepared, "fiat_quote", "source") != "static_mock" || len(prepared["payment_methods"].([]any)) != 7 {
		t.Fatalf("%v", prepared)
	}
	if s.wallet.Calls("make_invoice") != 0 {
		t.Error("showing the price made an invoice")
	}
	created := s.must(201, "/checkouts", `{"reference":"order"}`)
	hash, _ := at(created, "checkout", "payment_hash").(string)
	if at(created, "checkout", "bolt11") != "lnbcopenreceive000001" || at(created, "checkout", "expires_at") != at(created, "checkout", "created_at").(float64)+600 {
		t.Fatalf("%v", created)
	}
	if invoice := s.wallet.Invoices()[0]; invoice.Description != "Two coffees" || invoice.Metadata["reference"] != "order" {
		t.Errorf("the wallet was given %+v", invoice)
	}
	if again := s.must(201, "/checkouts", `{"reference":"order","memo":"mine"}`); at(again, "checkout", "payment_hash") != hash || s.wallet.Calls("make_invoice") != 1 {
		t.Errorf("a second press made another invoice: %v", again)
	}
	if named := s.must(200, "/checkouts/prepare", `{"reference":"order"}`); named["pending_payment_hash"] != hash {
		t.Errorf("%v", named)
	}
	check := `{"reference":"order","payment_hash":"` + strings.ToUpper(hash) + `"}`
	if waiting := s.must(200, "/payments/check", check); waiting["status"] != "pending" || waiting["paid"] != nil || waiting["payment_hash"] != hash {
		t.Errorf("%v", waiting)
	}
	s.settle(hash)
	s.clock.Advance(13 * time.Second)
	paid := s.must(200, "/payments/check", check)
	if paid["status"] != "settled" || at(paid, "paid", "bolt11") != "lnbcopenreceive000001" || at(paid, "paid", "rail") != "lightning" || at(paid, "details", "paid_at_source") != "settled_at" ||
		at(paid, "details", "transaction", "preimage") != nil || at(paid, "details", "transaction", "invoice") != nil || s.deliveries("order") != 1 {
		t.Errorf("%v", paid)
	}
	// Once paid, the shop is not asked for a price that it may no longer have.
	s.orderErr = openreceive.ErrUnknownReference
	if receipt := s.must(200, "/checkouts/prepare", `{"reference":"order"}`); at(receipt, "paid", "payment_hash") != hash {
		t.Errorf("%v", receipt)
	}
	for _, path := range []string{"/checkouts", "/swaps"} {
		body := `{"reference":"order"}`
		if path == "/swaps" {
			body = `{"reference":"order","pay_in_asset":"USDT_TRON"}`
		}
		if refused := s.must(409, path, body); refused["message"] != "This reference is already paid." || refused["retryable"] != nil {
			t.Errorf("%v", refused)
		}
	}
	if s.must(404, "/checkouts", `{"reference":"nobody"}`)["message"] != "Unknown reference." {
		t.Error("an unknown order")
	}
}

func TestASwapOverHTTP(t *testing.T) {
	t.Parallel()
	s := newSite(t)
	quote := s.must(200, "/swaps/quote", `{"reference":"order","pay_in_asset":"USDT_TRON"}`)
	if quote["available"] != true || quote["pay_amount"] != "1.05" || quote["pay_asset"] != "USDT_TRON" || s.wallet.Calls("make_invoice") != 0 {
		t.Errorf("%v", quote)
	}
	created := s.must(201, "/swaps", `{"reference":"order","pay_in_asset":"USDT_TRON"}`)
	made, _ := created["swap"].(map[string]any)
	hash, _ := made["payment_hash"].(string)
	// The payer has 15 minutes and the invoice behind the swap has 30.
	if made["deposit_amount"] != "1.05" || made["provider_expires_at"] != float64(start.Add(15*time.Minute).Unix()) || at(made, "checkout", "expires_at") != float64(start.Add(30*time.Minute).Unix()) {
		t.Fatalf("%v", made)
	}
	if text, _ := json.Marshal(created); bytes.Contains(text, []byte("testkit-token")) {
		t.Errorf("the token went out: %s", text)
	}
	selected := `{"reference":"order","payment_hash":"` + hash + `"}`
	if err := s.provider.RequireRefund("testkit-swap-1"); err != nil {
		t.Fatal(err)
	}
	if status := s.must(200, "/swaps/status", selected); status["provider_state"] != "refund_required" || status["checkout"] != nil {
		t.Errorf("%v", status)
	}
	refund := func(address string) string {
		return `{"reference":"order","payment_hash":"` + hash + `","refund_address":"` + address + `"}`
	}
	if refused := s.must(400, "/swaps/refunds", refund("0x1111111111111111111111111111111111111111")); refused["message"] != "refundAddress is not a valid USDT_TRON address." {
		t.Errorf("%v", refused)
	}
	if done := s.must(200, "/swaps/refunds", refund(refundAddress)); done["provider_state"] != "refund_pending" {
		t.Errorf("%v", done)
	}
	if again := s.must(409, "/swaps/refunds", refund(refundAddress)); again["message"] != "Swap cannot be refunded from provider state refund_pending." {
		t.Errorf("%v", again)
	}
	s.must(400, "/swaps", `{"reference":"order","pay_in_asset":"DOGE_DOGE"}`)
	// Paid over Lightning instead: the swap's own screen learns it.
	direct := at(s.must(201, "/checkouts", `{"reference":"order"}`), "checkout", "payment_hash").(string)
	s.settle(direct)
	s.clock.Advance(13 * time.Second)
	if seen := s.must(200, "/payments/check", selected); seen["status"] != "pending" || at(seen, "paid", "payment_hash") != direct {
		t.Errorf("%v", seen)
	}
	if refused := s.must(404, "/swaps/status", `{"reference":"order","payment_hash":"`+direct+`"}`); refused["message"] != "The host order has no swap data." {
		t.Errorf("%v", refused)
	}
}

// TestARefusedRequestCostsNothing also proves that no hook of the application
// runs before the request has the right shape.
func TestARefusedRequestCostsNothing(t *testing.T) {
	t.Parallel()
	s := newSite(t)
	s.sats("waiting", 5) // so that there is something to look for
	s.clock.Advance(13 * time.Second)
	calls := s.wallet.Calls("list_transactions")
	s.db.Close() // any use of the database is now a 503
	request := func(path, contentType, body string) *http.Request {
		made := httptest.NewRequest(http.MethodPost, "/openreceive"+path, strings.NewReader(body))
		if contentType != "" {
			made.Header.Set("Content-Type", contentType)
		}
		return made
	}
	chunked := request("/checkouts", "application/json", "")
	chunked.Body, chunked.ContentLength = io.NopCloser(io.LimitReader(endless{}, 1<<40)), -1
	crossSite := request("/checkouts", "application/json", `{"reference":"a"}`)
	crossSite.Header.Set("Sec-Fetch-Site", "Cross-Site")
	for name, c := range map[string]struct {
		request *http.Request
		status  int
		message string
	}{
		"an endless body":     {chunked, 413, "Request body is too large."},
		"another site":        {crossSite, 403, "Cross-site requests are not accepted."},
		"a form":              {request("/checkouts", "application/x-www-form-urlencoded", "reference=a"), 415, "Request content type must be application/json."},
		"no content type":     {request("/checkouts", "", `{"reference":"a"}`), 415, "Request content type must be application/json."},
		"broken JSON":         {request("/checkouts", "application/json", `{"reference":`), 400, "Request body must be a JSON object."},
		"two objects":         {request("/checkouts", "application/json", `{"reference":"a"} {}`), 400, "Request body must be a JSON object."},
		"a list":              {request("/checkouts", "application/json", `["a"]`), 400, "Request body must be a JSON object."},
		"null":                {request("/checkouts", "application/json", `null`), 400, "Request body must be a JSON object."},
		"an empty body":       {request("/checkouts", "application/json", ``), 400, "reference is required."},
		"a number":            {request("/checkouts", "application/json", `{"reference":5}`), 400, "reference is required."},
		"a blank reference":   {request("/checkouts", "application/json", `{"reference":"  "}`), 400, "reference is required."},
		"a long reference":    {request("/checkouts", "application/json", `{"reference":"`+strings.Repeat("é", 201)+`"}`), 400, "reference must be 200 characters or fewer."},
		"a price in sats":     {request("/checkouts", "application/json", `{"reference":"a","amount_msats":1000}`), 400, "This route does not accept a payer-supplied amount; the host resolves its order price."},
		"an unknown field":    {request("/checkouts", "application/json", `{"reference":"a","payment_hash":"b"}`), 400, "Unexpected request field for this route: payment_hash."},
		"camelCase":           {request("/payments/check", "application/json", `{"reference":"a","paymentHash":"b"}`), 400, "Unexpected request field for this route: paymentHash."},
		"another path":        {request("x/checkouts", "application/json", `{"reference":"a"}`), 404, "No OpenReceive route matched this method and path."},
		"a wrong method":      {httptest.NewRequest(http.MethodDelete, "/openreceive/swaps", nil), 405, "This OpenReceive route does not support that HTTP method."},
		"a POST for the rate": {request("/rates", "application/json", `{}`), 405, "This OpenReceive route does not support that HTTP method."},
	} {
		if status, answer := s.do(c.request); status != c.status || answer["message"] != c.message || answer["retryable"] != nil {
			t.Errorf("%s: %d %v", name, status, answer)
		}
	}
	if len(s.asked) != 0 || s.wallet.Calls("list_transactions") != calls || s.log.Len() != 0 {
		t.Errorf("%d hooks ran, %d looks at the wallet, log %q", len(s.asked), s.wallet.Calls("list_transactions")-calls, s.log.String())
	}
}

type endless struct{}

func (endless) Read(p []byte) (int, error) {
	for i := range p {
		p[i] = ' '
	}
	return len(p), nil
}

func TestTheApplicationDecidesWhoAndHowMuch(t *testing.T) {
	t.Parallel()
	s := newSite(t)
	hash := strings.Repeat("a", 64)
	calls := []struct {
		path, body string
		want       openreceivehttp.Call
	}{
		{"/checkouts/prepare", `{"reference":" order "}`, openreceivehttp.Call{Action: "checkout.prepare", Reference: "order"}},
		{"/checkouts", `{"reference":"order"}`, openreceivehttp.Call{Action: "checkout.create", Reference: "order"}},
		{"/payments/check", `{"reference":"order","payment_hash":"` + hash + `"}`, openreceivehttp.Call{Action: "payment.check", Reference: "order", PaymentHash: hash}},
		{"/swaps/quote", `{"reference":"order","pay_in_asset":"USDT_TRON"}`, openreceivehttp.Call{Action: "swap.quote", Reference: "order"}},
		{"/swaps", `{"reference":"order","pay_in_asset":"USDT_TRON"}`, openreceivehttp.Call{Action: "swap.create", Reference: "order"}},
		{"/swaps/status", `{"reference":"order","payment_hash":"` + hash + `"}`, openreceivehttp.Call{Action: "swap.read", Reference: "order", PaymentHash: hash}},
		{"/swaps/refunds", `{"reference":"order","payment_hash":"` + hash + `","refund_address":"x"}`, openreceivehttp.Call{Action: "swap.refund", Reference: "order", PaymentHash: hash}},
	}
	s.denied = true
	for _, c := range calls {
		s.asked = nil
		if refused := s.must(403, c.path, c.body); refused["code"] != "FORBIDDEN" || !strings.HasPrefix(refused["message"].(string), "Not authorized for this action.") {
			t.Errorf("%s: %v", c.path, refused)
		}
		if len(s.asked) != 1 || s.asked[0] != c.want {
			t.Errorf("%s: asked about %+v", c.path, s.asked)
		}
	}
	s.denied, s.authErr = false, errors.New("the session store at nostr+walletconnect://"+hash+"?relay=wss://r&secret="+hash+" is down")
	for _, c := range calls {
		if broken := s.must(500, c.path, c.body); broken["message"] != "Internal server error." || broken["code"] != "INTERNAL" {
			t.Errorf("%s: %v", c.path, broken)
		}
	}
	if !strings.Contains(s.log.String(), "the session store") || !strings.Contains(s.log.String(), "request_id=req_") || strings.Contains(s.log.String(), hash) {
		t.Errorf("the log says %s", s.log.String())
	}
	if s.wallet.Calls("make_invoice") != 0 || s.provider.Calls()["create"] != 0 {
		t.Error("a refused call made something")
	}
	s.authErr = nil
	for name, amount := range map[string]openreceive.Amount{"none": {}, "a negative one": openreceive.Sats(-1), "a word": openreceive.Fiat("USD", "ten"), "an unknown currency": openreceive.Fiat("EUR", "1.00")} {
		s.order.Amount = amount
		for _, path := range []string{"/checkouts/prepare", "/checkouts"} {
			if wrong := s.must(500, path, `{"reference":"order"}`); wrong["code"] != "INTERNAL" || !strings.HasPrefix(wrong["message"].(string), "The host ") {
				t.Errorf("%s: %v", name, wrong)
			}
		}
	}
	if s.wallet.Calls("make_invoice") != 0 {
		t.Error("a wrong price made an invoice")
	}
}

func TestLimitsMeterNewPaymentsOnly(t *testing.T) {
	t.Parallel()
	var limited []openreceivehttp.Action
	refuse := false
	s := newSite(t, func(o *openreceivehttp.Options) {
		o.RateLimit = func(_ *http.Request, call openreceivehttp.Call) error {
			limited = append(limited, call.Action)
			if refuse {
				return openreceive.RateLimited("Slow down.", 90*time.Second)
			}
			return nil
		}
	})
	s.must(201, "/checkouts", `{"reference":"order"}`)
	refuse = true
	s.must(201, "/checkouts", `{"reference":"order"}`) // the same invoice again
	if len(limited) != 1 {
		t.Errorf("limits ran for %v", limited)
	}
	request := httptest.NewRequest(http.MethodPost, "/openreceive/checkouts", strings.NewReader(`{"reference":"another"}`))
	request.Header.Set("Content-Type", "application/json")
	response := httptest.NewRecorder()
	s.handler.ServeHTTP(response, request)
	if response.Code != 429 || response.Header().Get("Retry-After") != "90" || !strings.Contains(response.Body.String(), `"message":"Slow down."`) || !strings.Contains(response.Body.String(), `"retryable":true`) {
		t.Errorf("%d %v %s", response.Code, response.Header(), response.Body)
	}
}

func TestTheBuiltInLimitCountsTheConnection(t *testing.T) {
	t.Parallel()
	database := dbtest.SQLite(t)
	s := newShop(t, database, func(o *openreceive.Options) { o.MintLimit.PerHour = 2 })
	serve := func(change func(*openreceivehttp.Options)) http.Handler {
		options := openreceivehttp.Options{
			Authorize: func(*http.Request, openreceivehttp.Call) (bool, error) { return true, nil },
			AmountFor: func(context.Context, string) (openreceivehttp.Order, error) {
				return openreceivehttp.Order{Amount: openreceive.Sats(5)}, nil
			},
			Logger: quiet,
		}
		change(&options)
		handler, err := openreceivehttp.New(s.engine, options)
		if err != nil {
			t.Fatal(err)
		}
		return handler
	}
	direct := serve(func(*openreceivehttp.Options) {})
	proxied := serve(func(o *openreceivehttp.Options) {
		o.ClientIP = func(r *http.Request) string { return r.Header.Get("X-Real-Ip") }
	})
	create := func(handler http.Handler, reference, header string) int {
		request := httptest.NewRequest(http.MethodPost, "/openreceive/checkouts", strings.NewReader(`{"reference":"`+reference+`"}`))
		request.RemoteAddr = "198.51.100.7:5555"
		request.Header.Set("Content-Type", "application/json")
		request.Header.Set("X-Real-Ip", header)
		request.Header.Set("X-Forwarded-For", header)
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, request)
		return response.Code
	}
	// A header a payer can write changes nothing.
	for i, want := range []int{201, 201, 429, 429} {
		if got := create(direct, "a"+string(rune('0'+i)), "203.0.113."+string(rune('0'+i))); got != want {
			t.Errorf("payment %d: %d, want %d", i, got, want)
		}
	}
	// The application's own proxy sets this one.
	if got := create(proxied, "b", "203.0.113.50"); got != 201 {
		t.Errorf("another payer behind the proxy: %d", got)
	}
}

func TestOneRequestLooksAtTheWalletOnce(t *testing.T) {
	t.Parallel()
	s := newSite(t)
	first := at(s.must(201, "/checkouts", `{"reference":"order"}`), "checkout", "payment_hash").(string)
	// Its time is nearly over, so the next press makes a new invoice. The
	// request's own look at the wallet has already asked about the old one.
	s.clock.Advance(9*time.Minute + 30*time.Second)
	before := s.wallet.Calls("list_transactions")
	second := at(s.must(201, "/checkouts", `{"reference":"order"}`), "checkout", "payment_hash").(string)
	if looks := s.wallet.Calls("list_transactions") - before; looks > 2 || first == second {
		t.Errorf("%d pages were read, hashes %s and %s", looks, first, second)
	}
	// A wallet that does not answer hides nothing the database knows.
	s.settle(second)
	s.clock.Advance(13 * time.Second)
	s.must(200, "/payments/check", `{"reference":"order","payment_hash":"`+second+`"}`)
	s.wallet.SetDown(testkit.Unreachable())
	s.clock.Advance(13 * time.Second)
	if paid := s.must(200, "/payments/check", `{"reference":"order","payment_hash":"`+first+`"}`); at(paid, "paid", "payment_hash") != second {
		t.Errorf("%v", paid)
	}
	if down := s.must(503, "/checkouts", `{"reference":"fresh"}`); down["retryable"] != true || down["code"] != "WALLET_UNAVAILABLE" {
		t.Errorf("%v", down)
	}
}

// A request's own look at the wallet is older than what it then reads from the
// database. A payment recorded in between, by another process or the worker,
// is the answer: a recorded payment is never taken back.
func TestACheckNeverCallsARecordedPaymentPending(t *testing.T) {
	t.Parallel()
	var between func()
	s := newSite(t, func(o *openreceivehttp.Options) {
		o.Authorize = func(_ *http.Request, call openreceivehttp.Call) (bool, error) {
			if call.Action == openreceivehttp.CheckPayment && between != nil {
				between()
			}
			return true, nil
		}
	})
	hash := at(s.must(201, "/checkouts", `{"reference":"order"}`), "checkout", "payment_hash").(string)
	// The look reads the invoice as unpaid. Before the answer is written, it is
	// paid and another pass records it.
	between = func() {
		between = nil
		s.settle(hash)
		if pass := s.look(); pass.Settled != 1 {
			t.Errorf("the pass in between: %+v", pass)
		}
	}
	s.clock.Advance(13 * time.Second)
	looks := s.wallet.Calls("list_transactions")
	answer := s.must(200, "/payments/check", `{"reference":"order","payment_hash":"`+hash+`"}`)
	if between != nil || s.wallet.Calls("list_transactions") == looks {
		t.Fatal("the request did not look at the wallet before it read the database")
	}
	if answer["status"] != "settled" || answer["paid_at"] == nil || at(answer, "paid", "payment_hash") != hash || s.deliveries("order") != 1 {
		t.Errorf("%v", answer)
	}
}

func TestAPayerWhoLeavesDoesNotEndTheLook(t *testing.T) {
	t.Parallel()
	s := newSite(t)
	order := s.sats("somebody-else", 5)
	s.settle(order.PaymentHash)
	s.clock.Advance(13 * time.Second)
	ctx, leave := context.WithCancel(t.Context())
	s.wallet.OnCall(func(string) { leave() })
	request := httptest.NewRequest(http.MethodPost, "/openreceive/checkouts/prepare", strings.NewReader(`{"reference":"order"}`)).WithContext(ctx)
	request.Header.Set("Content-Type", "application/json")
	s.handler.ServeHTTP(httptest.NewRecorder(), request)
	if s.deliveries("somebody-else") != 1 {
		t.Error("a payment of another order was not recorded")
	}
}

func TestRates(t *testing.T) {
	t.Parallel()
	s := newSite(t)
	s.sats("waiting", 5)
	s.clock.Advance(13 * time.Second)
	looks := s.wallet.Calls("list_transactions")
	get := func(query string) (int, map[string]any) {
		return s.do(httptest.NewRequest(http.MethodGet, "/openreceive/rates"+query, nil))
	}
	for _, query := range []string{"", "?currencies=usd", "?currencies=%20USD%20,"} {
		if status, rates := get(query); status != 200 || at(rates, "bitcoin", "usd") != "50000.00" {
			t.Errorf("%s: %d %v", query, status, rates)
		}
	}
	for _, query := range []string{"?currencies=", "?currencies=,", "?currencies=U1D", "?currencies=EUR"} {
		if status, refused := get(query); status != 400 || refused["code"] != "INVALID_REQUEST" {
			t.Errorf("%s: %d %v", query, status, refused)
		}
	}
	if s.wallet.Calls("list_transactions") != looks {
		t.Error("reading a rate looked at the wallet")
	}
}

func TestTheHandlerCanBeMountedAnywhere(t *testing.T) {
	t.Parallel()
	s := newSite(t)
	options := func(prefix string) openreceivehttp.Options {
		return openreceivehttp.Options{
			Prefix:    prefix,
			Authorize: func(*http.Request, openreceivehttp.Call) (bool, error) { return true, nil },
			AmountFor: func(context.Context, string) (openreceivehttp.Order, error) {
				return openreceivehttp.Order{Amount: openreceive.Sats(5)}, nil
			},
		}
	}
	for path, c := range map[string]struct {
		prefix string
		wrap   func(http.Handler) http.Handler
	}{
		"/openreceive/checkouts/prepare":  {"", func(h http.Handler) http.Handler { return h }},
		"/api/pay/checkouts/prepare/":     {"api/pay/", func(h http.Handler) http.Handler { return h }},
		"/stripped/checkouts/prepare":     {"/", func(h http.Handler) http.Handler { return http.StripPrefix("/stripped", h) }},
		"/shop/openreceive/swaps/quote":   {"/shop/openreceive", func(h http.Handler) http.Handler { return h }},
		"/shop/openreceive/payments/none": {"/shop/openreceive", func(h http.Handler) http.Handler { return h }},
	} {
		handler, err := openreceivehttp.New(s.engine, options(c.prefix))
		if err != nil {
			t.Fatal(err)
		}
		mux := http.NewServeMux()
		mux.Handle("/", c.wrap(handler))
		server := httptest.NewServer(mux)
		body := `{"reference":"order"}`
		want := 200
		if strings.Contains(path, "quote") {
			body = `{"reference":"order","pay_in_asset":"SOL_SOL"}`
		}
		if strings.HasSuffix(path, "none") {
			want = 404
		}
		response, err := http.Post(server.URL+path, "application/json", strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		if _ = response.Body.Close(); response.StatusCode != want {
			t.Errorf("%s: %d, want %d", path, response.StatusCode, want)
		}
		server.Close()
	}
	if _, err := openreceivehttp.New(s.engine, openreceivehttp.Options{AmountFor: options("").AmountFor}); err == nil {
		t.Error("a handler without Authorize was made")
	}
	if _, err := openreceivehttp.New(s.engine, openreceivehttp.Options{Authorize: options("").Authorize}); err == nil {
		t.Error("a handler without AmountFor was made")
	}
}

func TestAFailedRequestIsLoggedWithItsCause(t *testing.T) {
	t.Parallel()
	s := newSite(t)
	secret := strings.Repeat("c", 64)
	s.wallet.FailNext("make_invoice", &openreceive.WalletError{Code: openreceive.CodeInternal, Message: "node offline, see nostr+walletconnect://" + secret + "?secret=" + secret})
	refused := s.must(503, "/checkouts", `{"reference":"order"}`)
	id, _ := refused["request_id"].(string)
	if log := s.log.String(); id == "" || !strings.Contains(log, id) || !strings.Contains(log, "node offline") || strings.Contains(log, secret) {
		t.Errorf("request %s, log %s", id, log)
	}
	if strings.Contains(refused["message"].(string), "node offline") {
		t.Errorf("the payer reads the wallet's own words: %v", refused)
	}
}

// What a wallet or its relay says about a failure is for the operator. A payer
// reads the fixed sentence of the code, under the same code, status and retry
// advice as before.
func TestAPayerNeverReadsTheWalletsOwnWords(t *testing.T) {
	t.Parallel()
	const relay = "relay.wallet.example"
	words := "could not connect to the wallet's relay: dial wss://" + relay + "/v1: connection refused by node 03abc"
	for name, c := range map[string]struct {
		method    string
		code      openreceive.ErrorCode
		status    int
		retryable any
		message   string
	}{
		"the wallet fails inside":       {"make_invoice", openreceive.CodeInternal, 503, true, "NWC wallet service returned an internal error."},
		"the wallet is out of reach":    {"make_invoice", openreceive.CodeWalletUnavailable, 503, true, "NWC wallet service is unavailable."},
		"the wallet refuses the call":   {"make_invoice", openreceive.CodeRestricted, 502, nil, "NWC wallet service restricted this request."},
		"the wallet's check has failed": {"get_info", openreceive.CodeInternal, 503, true, "The payment service is not available. Please try again shortly."},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			s := newSite(t)
			s.wallet.FailNext(c.method, &openreceive.WalletError{Code: c.code, Message: words})
			request := httptest.NewRequest(http.MethodPost, "/openreceive/checkouts", strings.NewReader(`{"reference":"order"}`))
			request.Header.Set("Content-Type", "application/json")
			response := httptest.NewRecorder()
			s.handler.ServeHTTP(response, request)
			sent := response.Body.String()
			if strings.Contains(sent, relay) || strings.Contains(sent, "wss:") || strings.Contains(sent, "03abc") || strings.Contains(sent, "connection refused") {
				t.Errorf("the payer reads the wallet's own words: %s", sent)
			}
			var refused map[string]any
			if err := json.Unmarshal(response.Body.Bytes(), &refused); err != nil {
				t.Fatalf("%s: %v", sent, err)
			}
			code := string(c.code)
			if c.method == "get_info" {
				code = string(openreceive.CodeWalletUnavailable)
			}
			fields := 3 // code, message and request_id
			if c.retryable != nil {
				fields++
			}
			if response.Code != c.status || refused["code"] != code || refused["retryable"] != c.retryable || refused["message"] != c.message || len(refused) != fields {
				t.Errorf("status %d: %s", response.Code, sent)
			}
			if log := s.log.String(); !strings.Contains(log, relay) {
				t.Errorf("the operator's log lost the wallet's own words: %s", log)
			}
		})
	}
}
