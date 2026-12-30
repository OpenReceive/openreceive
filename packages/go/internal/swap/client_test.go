package swap_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/OpenReceive/openreceive/packages/go/internal/swap"
	"github.com/OpenReceive/openreceive/packages/go/internal/swaptest"
)

const invoice = "lnbcopenreceive000001"

func start(t *testing.T, host string) (*swaptest.Server, *swap.Client, *atomic.Int64) {
	t.Helper()
	server := swaptest.New(t, host)
	connection, err := swap.ParseURI(server.URI())
	if err != nil {
		t.Fatal(err)
	}
	clock := new(atomic.Int64)
	clock.Store(1_900_000_000)
	return server, swap.NewClient(connection, server.Client(), clock.Load), clock
}

func kindOf(err error) swap.Kind {
	var failure *swap.Error
	if errors.As(err, &failure) {
		return failure.Kind
	}
	return ""
}

func TestCreateSendsTheExactAmountAndReadsTheOrder(t *testing.T) {
	server, client, _ := start(t, "swap.test")
	server.Answer("create", swaptest.Data(swaptest.Order("NEW", 1_900_000_600, `,"from":{"address":"`+swaptest.TronAddress+`","amount":1.0500,"tag":77}`)))
	order, err := client.Create(t.Context(), "USDT_TRON", invoice, 20_001_000)
	if err != nil {
		t.Fatal(err)
	}
	if want := `{"type":"fixed","fromCcy":"USDTTRC","toCcy":"BTCLN","direction":"to","amount":"0.00020001","toAddress":"` + invoice + `"}`; server.Body("create") != want {
		t.Errorf("sent %s\nwant %s", server.Body("create"), want)
	}
	if want := `{"type":"fixed","fromCcy":"USDTTRC","toCcy":"BTCLN","direction":"to","amount":"0.00020001"}`; server.Body("price") != want {
		t.Errorf("asked for the fee with %s", server.Body("price"))
	}
	want := swap.Order{
		Provider: "swap-test", ProviderOrderID: "ORDER1", ProviderToken: swaptest.Token, PayInAsset: "USDT_TRON", DepositAddress: swaptest.TronAddress,
		DepositMemo: "77", DepositAmount: "1.05", ExpiresAt: 1_900_000_600, State: "awaiting_deposit",
	}
	fee := order.Fee
	if order.Fee = nil; order != want {
		t.Errorf("got  %s\nwant %s", encoded(order), encoded(want))
	}
	if fee == nil || *fee != (swap.Fee{Currency: "USD", PayInFiat: "1.07", PayoutFiat: "1.00"}) {
		t.Errorf("fee = %+v", fee)
	}
	for _, printed := range []string{fmt.Sprint(order), fmt.Sprintf("%+v", order), fmt.Sprintf("%#v", order), fmt.Sprintf("%+v", &order), fmt.Sprintf("%v", []swap.Order{order})} {
		if strings.Contains(printed, swaptest.Token) {
			t.Errorf("the token is printed: %s", printed)
		}
	}
}

func encoded(value any) string {
	text, _ := json.Marshal(value)
	return string(text)
}

func TestAnOrderNeedsNoFee(t *testing.T) {
	server, client, _ := start(t, "swap.test")
	server.Answer("price", swaptest.Answer{Status: http.StatusBadGateway})
	if order, err := client.Create(t.Context(), "USDT_TRON", invoice, 20_000_000); err != nil || order.Fee != nil {
		t.Fatalf("order %v, error %v", order, err)
	}
}

func TestQuoteRoundsUpAndNamesTheLimits(t *testing.T) {
	_, client, _ := start(t, "swap.test")
	for _, c := range []struct {
		msats       int64
		pay, reason string
	}{
		// (20,000 + 150 sats) × 60 / 0.001 BTC = 12.09 USDT
		{20_000_000, "12.09", ""},
		// (20,001 + 150) sats, and never less than the exact amount
		{20_000_001, "12.0906", ""},
		{1_000_000, "", "amount_too_small"},
		{15_001_000_000, "", "amount_too_large"},
	} {
		terms, err := client.Quote(t.Context(), "USDT_TRON", c.msats)
		if err != nil || terms.PayAmount != c.pay || terms.Unavailable != c.reason {
			t.Errorf("%d msats: %+v, %v", c.msats, terms, err)
		}
		if terms.MinimumMsats != 2_500_000 || terms.MaximumMsats != 15_000_000_000 || terms.MinimumPayAmount != "1.5" || terms.MaximumPayAmount != "9000" {
			t.Errorf("limits %+v", terms)
		}
	}
	// The list has SOL and no Lightning rate for it.
	if terms, err := client.Quote(t.Context(), "SOL_SOL", 20_000_000); err != nil || terms.Unavailable != "pair_temporarily_unavailable" {
		t.Errorf("SOL: %+v, %v", terms, err)
	}
	// USDT on Ethereum is listed and not accepted.
	if _, err := client.Quote(t.Context(), "USDT_ETH", 20_000_000); kindOf(err) != swap.Refused {
		t.Errorf("USDT on Ethereum: %v", err)
	}
	offers, err := client.Offers(t.Context())
	if err != nil || len(offers) != 2 || offers[0].Asset != "SOL_SOL" || offers[0].Unavailable == "" || offers[1].Asset != "USDT_TRON" || offers[1].Unavailable != "" {
		t.Errorf("offers %+v, %v", offers, err)
	}
}

func TestFailuresAreTold(t *testing.T) {
	for name, c := range map[string]struct {
		answer swaptest.Answer
		kind   swap.Kind
		wait   int64
	}{
		"a refusal":        {swaptest.Refusal("Order could not be created"), swap.Refused, 0},
		"a client error":   {swaptest.Answer{Status: 403, Body: `{"code":403,"msg":"no"}`}, swap.Refused, 0},
		"a redirect":       {swaptest.Answer{Status: 302, Header: http.Header{"Location": {"https://swap.test/api/v2/order"}}}, swap.Refused, 0},
		"a 502 page":       {swaptest.Answer{Status: 502, Body: "bad gateway"}, swap.Unreachable, 0},
		"no JSON":          {swaptest.Answer{Body: "<html>"}, swap.Unreachable, 0},
		"no code":          {swaptest.Answer{Body: `{"data":{}}`}, swap.Refused, 0},
		"no address":       {swaptest.Data(`{"id":"A","token":"B","from":{"amount":"1"},"time":{"expiration":1900000600}}`), swap.Refused, 0},
		"no expiration":    {swaptest.Data(`{"id":"A","token":"B","from":{"amount":"1","address":"x"}}`), swap.Refused, 0},
		"a text amount":    {swaptest.Data(`{"id":"A","token":"B","from":{"amount":"1,05","address":"x"},"time":{"expiration":1900000600}}`), swap.Refused, 0},
		"a 429":            {swaptest.Answer{Status: 429, Body: `{"code":429,"msg":"Too many"}`}, swap.RateLimited, 0},
		"a 429 header":     {swaptest.Answer{Status: 429, Header: http.Header{"Retry-After": {"12"}}}, swap.RateLimited, 12},
		"a 429 body":       {swaptest.Answer{Status: 429, Body: `{"code":429,"data":{"retry_after":7.2}}`}, swap.RateLimited, 8},
		"a 429 with a day": {swaptest.Answer{Status: 429, Header: http.Header{"Retry-After": {"Wed, 21 Oct 2030 07:28:00 GMT"}}}, swap.RateLimited, 0},
	} {
		t.Run(name, func(t *testing.T) {
			server, client, _ := start(t, "swap.test")
			server.Answer("create", c.answer)
			_, err := client.Create(t.Context(), "USDT_TRON", invoice, 20_000_000)
			var failure *swap.Error
			if !errors.As(err, &failure) || failure.Kind != c.kind || failure.RetryAfter != c.wait || failure.Local {
				t.Fatalf("got %#v", err)
			}
			if server.Calls()["create"] != 1 || server.Calls()["order"] != 0 {
				t.Errorf("calls %v", server.Calls())
			}
			for _, private := range []string{"synthetic-key", "synthetic-secret", invoice} {
				if strings.Contains(err.Error(), private) {
					t.Errorf("%q is in %q", private, err)
				}
			}
		})
	}
}

func TestAProviderThatNeverAnswersIsLeft(t *testing.T) {
	server, client, _ := start(t, "swap.test")
	if _, err := client.Offers(t.Context()); err != nil {
		t.Fatal(err)
	}
	server.Answer("order", swaptest.Answer{Hang: true})
	ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancel()
	if _, err := client.Status(ctx, saved()); kindOf(err) != swap.Unreachable {
		t.Fatalf("got %v", err)
	}
}

func TestAWrongSecretIsARefusalWithoutTheSecret(t *testing.T) {
	server := swaptest.New(t, "swap.test")
	connection, err := swap.ParseURI(strings.Replace(server.URI(), "synthetic-secret", "another-secret", 1))
	if err != nil {
		t.Fatal(err)
	}
	client := swap.NewClient(connection, server.Client(), time.Now().Unix)
	if _, err = client.Offers(t.Context()); kindOf(err) != swap.Refused || !strings.Contains(err.Error(), "wrong signature") || strings.Contains(err.Error(), "another-secret") {
		t.Fatalf("got %v", err)
	}
	for _, printed := range []string{fmt.Sprintf("%v", connection), fmt.Sprintf("%+v", connection), fmt.Sprintf("%#v", connection)} {
		if strings.Contains(printed, "secret") || strings.Contains(printed, "synthetic") {
			t.Errorf("the credentials are printed: %s", printed)
		}
	}
}

func saved() swap.Order {
	return swap.Order{
		Provider: "swap-test", ProviderOrderID: "ORDER1", ProviderToken: swaptest.Token, PayInAsset: "USDT_TRON", DepositAddress: swaptest.TronAddress,
		DepositAmount: "1.05", ExpiresAt: 1_900_000_600, State: "awaiting_deposit",
	}
}

func TestStatusKeepsWhatTheProviderLeavesOut(t *testing.T) {
	server, client, _ := start(t, "swap.test")
	// Too little was sent.
	server.Answer("order", swaptest.Data(swaptest.Order("EMERGENCY", 1_900_000_600,
		`,"emergency":{"status":["LESS"],"choice":"NONE","repeat":"1"},"from":{"address":"`+swaptest.TronAddress+`","amount":"1.05","tx":{"id":"deposit","amount":"0.5"}}`)))
	short, err := client.Status(t.Context(), saved())
	if err != nil {
		t.Fatal(err)
	}
	if short.State != "refund_required" || short.RefundReason != "underpaid" || short.DepositTxID != "deposit" || short.DepositReceivedAmount != "0.5" || short.EmergencyRepeat == nil || !*short.EmergencyRepeat {
		t.Fatalf("got %s", encoded(short))
	}
	if want := `{"id":"ORDER1","token":"` + swaptest.Token + `"}`; server.Body("order") != want {
		t.Errorf("asked with %s", server.Body("order"))
	}
	// An answer with nothing in it changes nothing.
	server.Answer("order", swaptest.Data(`{}`))
	same, err := client.Status(t.Context(), short)
	if err != nil || encoded(same) != encoded(short) {
		t.Errorf("got  %s, %v\nwant %s", encoded(same), err, encoded(short))
	}
	// The refund went out: the reason still says why.
	server.Answer("order", swaptest.Data(`{"status":"EMERGENCY","emergency":{"choice":"REFUND"},"back":{"tx":{"id":"refund"},"amount":"0.4"}}`))
	refunded, err := client.Status(t.Context(), short)
	if err != nil || refunded.State != "refunded" || refunded.RefundReason != "underpaid" || refunded.RefundTxID != "refund" || refunded.RefundAmount != "0.4" {
		t.Errorf("got %s, %v", encoded(refunded), err)
	}
	// Another order's answer is never used.
	server.Answer("order", swaptest.Data(strings.Replace(swaptest.Order("DONE", 1_900_000_600, ""), "ORDER1", "ORDER2", 1)))
	if _, err := client.Status(t.Context(), saved()); kindOf(err) != swap.Unreachable {
		t.Errorf("another order: %v", err)
	}
	if err := client.Refund(t.Context(), short, "TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf"); err != nil {
		t.Fatal(err)
	}
	if want := `{"id":"ORDER1","token":"` + swaptest.Token + `","choice":"REFUND","address":"TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf"}`; server.Body("emergency") != want {
		t.Errorf("asked for the refund with %s", server.Body("emergency"))
	}
}

// A provider that sends an amount as a JSON number may write a dust deposit
// with an exponent. The amount is the decimal the provider meant, never "1e-07":
// that is no decimal amount, and the payer's status poll would fail with it.
func TestATinyAmountSentAsANumberIsTheDecimalItIs(t *testing.T) {
	server, client, _ := start(t, "swap.test")
	server.Answer("order", swaptest.Data(`{"status":"EMERGENCY","emergency":{"status":["LESS"]},"from":{"tx":{"id":"deposit","amount":1e-07}},"back":{"amount":0.00000015}}`))
	order, err := client.Status(t.Context(), saved())
	if err != nil || order.DepositReceivedAmount != "0.0000001" || order.RefundAmount != "0.00000015" || order.State != "refund_required" {
		t.Fatalf("got %s, %v", encoded(order), err)
	}
	// Ordinary numbers and text are untouched.
	for sent, want := range map[string]string{`0.0000001`: "0.0000001", `6.25`: "6.25", `"0.00000010"`: "0.00000010", `1e21`: "1000000000000000000000"} {
		server.Answer("order", swaptest.Data(`{"status":"EMERGENCY","from":{"tx":{"amount":`+sent+`}}}`))
		if order, err := client.Status(t.Context(), saved()); err != nil || order.DepositReceivedAmount != want {
			t.Errorf("%s was read as %q, %v", sent, order.DepositReceivedAmount, err)
		}
	}
}

func TestListsAreCachedAndSharedAndFailClosed(t *testing.T) {
	server, client, clock := start(t, "swap.test")
	var group sync.WaitGroup
	for range 20 {
		group.Go(func() {
			if offers, err := client.Offers(t.Context()); err != nil || len(offers) != 2 {
				t.Errorf("%v, %v", offers, err)
			}
		})
	}
	group.Wait()
	if calls := server.Calls(); calls["ccies"] != 1 || calls["rates"] != 1 {
		t.Fatalf("twenty readers made the calls %v", calls)
	}
	// A rate is good for 15 seconds and never longer.
	server.Answer("rates", swaptest.Answer{Status: http.StatusInternalServerError})
	clock.Add(14)
	if _, err := client.Offers(t.Context()); err != nil {
		t.Fatal(err)
	}
	clock.Add(1)
	for range 3 {
		if _, err := client.Offers(t.Context()); kindOf(err) != swap.Unreachable {
			t.Fatalf("an old rate was used: %v", err)
		}
	}
	if calls := server.Calls()["rates"]; calls != 2 {
		t.Errorf("the failing list was asked %d times", calls-1)
	}
	server.Answer("rates", swaptest.Answer{Body: swaptest.Rates})
	clock.Add(60)
	if _, err := client.Offers(t.Context()); err != nil {
		t.Fatal(err)
	}
	// The assets change slowly: an old list stands in for a failing one, for two
	// days.
	server.Answer("ccies", swaptest.Answer{Status: http.StatusBadGateway})
	clock.Add(24 * 3600)
	if _, err := client.Offers(t.Context()); err != nil {
		t.Fatalf("a day later: %v", err)
	}
	clock.Add(24 * 3600)
	if _, err := client.Offers(t.Context()); kindOf(err) != swap.Unreachable {
		t.Fatalf("two days later: %v", err)
	}
}

// A page in place of the list of rates is a provider that is down, whatever
// status it came with: only an error lets the backup provider stand in.
func TestAnAnswerWithNoRatesIsNoAnswer(t *testing.T) {
	for name, body := range map[string]string{
		"a page":        "<!DOCTYPE html><html><head><title>Just a moment...</title></head><body>Checking your browser</body></html>",
		"nothing":       "",
		"an empty list": `<?xml version="1.0" encoding="UTF-8"?><rates></rates>`,
	} {
		t.Run(name, func(t *testing.T) {
			server, client, clock := start(t, "swap.test")
			server.Answer("rates", swaptest.Answer{Body: body})
			if offers, err := client.Offers(t.Context()); kindOf(err) != swap.Unreachable {
				t.Fatalf("offers %+v, %v", offers, err)
			}
			if _, err := client.Quote(t.Context(), "USDT_TRON", 20_000_000); kindOf(err) != swap.Unreachable {
				t.Errorf("a quote: %v", err)
			}
			// The list is asked for again a minute later, like any failed one.
			server.Answer("rates", swaptest.Answer{Body: swaptest.Rates})
			clock.Add(60)
			if offers, err := client.Offers(t.Context()); err != nil || len(offers) != 2 || server.Calls()["rates"] != 2 {
				t.Errorf("after the list came back: %+v, %v, calls %v", offers, err, server.Calls())
			}
		})
	}
	// A list that has rates, and none for what this shop takes, is an answer.
	server, client, _ := start(t, "swap.test")
	server.Answer("rates", swaptest.Answer{Body: `<rates><item><from>SOL</from><to>BTC</to><in>1</in><out>0.002</out><amount>5</amount><minamount>1</minamount><maxamount>2</maxamount></item></rates>`})
	if terms, err := client.Quote(t.Context(), "USDT_TRON", 20_000_000); err != nil || terms.Unavailable != "pair_temporarily_unavailable" {
		t.Errorf("a list without this pair: %+v, %v", terms, err)
	}
}

func TestOneCallerLeavingDoesNotFailTheOthers(t *testing.T) {
	_, client, _ := start(t, "swap.test")
	gone, cancel := context.WithCancel(t.Context())
	cancel()
	// Whoever starts the fetch finishes it.
	if _, err := client.Offers(gone); err != nil {
		t.Fatal(err)
	}
}

func TestFixedFloatCallsAreCounted(t *testing.T) {
	server, client, clock := start(t, "ff.io")
	server.Answer("create", swaptest.Refusal("no"))
	server.Answer("ccies", swaptest.Data(swaptest.Currencies))
	for i := range 3 {
		if _, err := client.Create(t.Context(), "USDT_TRON", invoice, 20_000_000); kindOf(err) != swap.Refused {
			t.Fatalf("create %d: %v", i, err)
		}
	}
	// The list took 1 of the 200, so a fourth create does not fit.
	var held *swap.Error
	if err := client.CanCreate(); !errors.As(err, &held) || !held.Local || held.RetryAfter != 60 {
		t.Fatalf("got %#v", held)
	}
	if _, err := client.Create(t.Context(), "USDT_TRON", invoice, 20_000_000); !errors.As(err, &held) || !held.Local || server.Calls()["create"] != 3 {
		t.Fatalf("%v after %v", err, server.Calls())
	}
	clock.Add(60)
	if err := client.CanCreate(); err != nil {
		t.Fatal(err)
	}
	if _, client, _ := start(t, "swap.test"); client.CanCreate() != nil {
		t.Error("another provider is counted")
	}
}

func FuzzParseURI(f *testing.F) {
	f.Add("lightning+swapconnect://ff.example/v1?key=synthetic-key&secret=synthetic-secret")
	f.Add("lightning+swapconnect://[::1]:8443/a%2Fb/?key=%00&secret=%ff")
	f.Add("lightning+swapconnect:///?key=a&key=b&secret=c")
	f.Fuzz(func(t *testing.T, uri string) {
		connection, err := swap.ParseURI(uri)
		if err != nil {
			if text := strings.TrimSpace(uri); len(text) > 40 && strings.Contains(err.Error(), text) {
				t.Errorf("the code is in the error %q", err)
			}
			return
		}
		if !strings.HasPrefix(connection.BaseURL, "https://") || !strings.HasSuffix(connection.BaseURL, "/") || !swap.ValidProviderID(connection.ProviderID) {
			t.Errorf("%q became %s and %q", uri, connection.BaseURL, connection.ProviderID)
		}
	})
}
