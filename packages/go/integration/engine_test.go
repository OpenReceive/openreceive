package integration

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	openreceive "github.com/OpenReceive/openreceive/packages/go"
	"github.com/OpenReceive/openreceive/packages/go/integration/dbtest"
	"github.com/OpenReceive/openreceive/packages/go/internal/rates"
	"github.com/OpenReceive/openreceive/packages/go/testkit"
)

func (s *shop) issue(request openreceive.LightningRequest) (openreceive.Checkout, error) {
	s.t.Helper()
	return s.engine.IssueLightning(context.Background(), request)
}

func usd(reference, value string) openreceive.LightningRequest {
	return openreceive.LightningRequest{Reference: reference, Amount: openreceive.Fiat("USD", value)}
}

func TestAPriceInDollars(t *testing.T) {
	t.Parallel()
	s := newShop(t, dbtest.SQLite(t))
	order, err := s.issue(openreceive.LightningRequest{
		Reference: "order", Amount: openreceive.Fiat("usd", "1.00"), Description: "One coffee", Metadata: map[string]any{"table": 7},
	})
	if err != nil {
		t.Fatal(describe(err))
	}
	if order.AmountMsats != 2_000_000 || order.Quote == nil || order.Quote.BTCPrice != "50000.00" || order.Quote.Source != "static_mock" ||
		order.Quote.ExpiresAt.Sub(order.Quote.AsOf) != 10*time.Minute || !order.Original.Equal(openreceive.Fiat("USD", "1.00")) {
		t.Fatalf("%+v %+v", order, order.Quote)
	}
	if made := s.wallet.Invoices()[0]; made.Description != "One coffee" || made.Metadata["table"] != 7 || made.Metadata["reference"] != "order" {
		t.Errorf("the wallet was given %+v", made)
	}
	again, err := s.issue(usd("order", "1.00"))
	if err != nil || !again.Reused || again.Bolt11 != order.Bolt11 {
		t.Errorf("%+v %v", again, err)
	}
	_, err = s.issue(usd("order", "2.00"))
	if refused := wantErr(t, err, openreceive.ErrAmountChanged); refused.Code != openreceive.CodeConflict || refused.Retryable {
		t.Errorf("%#v", refused)
	}
	request := usd("order", "2.00")
	request.ReuseAtOldAmount = true
	if old, err := s.issue(request); err != nil || old.AmountMsats != 2_000_000 {
		t.Errorf("%+v %v", old, err)
	}
	s.settle(order.PaymentHash)
	s.look()
	if paid := s.paidOrders()[0]; !paid.Original.Equal(openreceive.Fiat("USD", "1.00")) || paid.Quote == nil {
		t.Errorf("OnPaid was given %+v", paid)
	}
}

func TestRefusedRequests(t *testing.T) {
	t.Parallel()
	s := newShop(t, dbtest.SQLite(t))
	for name, c := range map[string]struct {
		request openreceive.LightningRequest
		kind    error
	}{
		"no reference":           {openreceive.LightningRequest{Amount: openreceive.Sats(5)}, nil},
		"a blank reference":      {openreceive.LightningRequest{Reference: " ", Amount: openreceive.Sats(5)}, nil},
		"a long reference":       {openreceive.LightningRequest{Reference: strings.Repeat("a", 201), Amount: openreceive.Sats(5)}, nil},
		"a binary reference":     {openreceive.LightningRequest{Reference: "a\x00b", Amount: openreceive.Sats(5)}, nil},
		"no amount":              {openreceive.LightningRequest{Reference: "a"}, openreceive.ErrInvalidAmount},
		"zero":                   {openreceive.LightningRequest{Reference: "a", Amount: openreceive.Sats(0)}, openreceive.ErrInvalidAmount},
		"a negative amount":      {openreceive.LightningRequest{Reference: "a", Amount: openreceive.Sats(-5)}, openreceive.ErrInvalidAmount},
		"a word":                 {usd("a", "ten"), openreceive.ErrInvalidAmount},
		"an unconfigured euro":   {openreceive.LightningRequest{Reference: "a", Amount: openreceive.Fiat("EUR", "1.00")}, openreceive.ErrInvalidAmount},
		"both descriptions":      {openreceive.LightningRequest{Reference: "a", Amount: openreceive.Sats(5), Description: "x", DescriptionHash: strings.Repeat("a", 64)}, nil},
		"metadata over the size": {openreceive.LightningRequest{Reference: "a", Amount: openreceive.Sats(5), Metadata: map[string]any{"x": strings.Repeat("y", 3_900)}}, nil},
	} {
		_, err := s.issue(c.request)
		var known *openreceive.Error
		if !errors.As(err, &known) || known.Code != openreceive.CodeInvalidRequest || known.Status != 400 || (c.kind != nil && !errors.Is(err, c.kind)) {
			t.Errorf("%s: %#v", name, err)
		}
	}
	if made := s.wallet.Calls("make_invoice"); made != 0 {
		t.Errorf("the wallet was asked for %d invoices", made)
	}
}

func TestWhatAWalletMayAnswer(t *testing.T) {
	t.Parallel()
	for name, c := range map[string]struct {
		change func(*openreceive.Invoice)
		ok     bool
	}{
		"another amount":    {func(i *openreceive.Invoice) { i.AmountMsats++ }, false},
		"no amount":         {func(i *openreceive.Invoice) { i.AmountMsats = 0 }, false},
		"no invoice":        {func(i *openreceive.Invoice) { i.Bolt11 = "" }, false},
		"no payment hash":   {func(i *openreceive.Invoice) { i.PaymentHash = "" }, false},
		"a bad hash":        {func(i *openreceive.Invoice) { i.PaymentHash = "xyz" }, false},
		"another expiry":    {func(i *openreceive.Invoice) { i.ExpiresAt = i.CreatedAt.Add(time.Hour) }, true},
		"no times":          {func(i *openreceive.Invoice) { i.CreatedAt, i.ExpiresAt = time.Time{}, time.Time{} }, true},
		"an uppercase hash": {func(i *openreceive.Invoice) { i.PaymentHash = strings.ToUpper(i.PaymentHash) }, true},
	} {
		t.Run(name, func(t *testing.T) {
			s := newShop(t, dbtest.SQLite(t))
			s.wallet.Tamper(c.change)
			order, err := s.issue(openreceive.LightningRequest{Reference: "order", Amount: openreceive.Sats(5)})
			if c.ok {
				if err != nil || order.ExpiresAt.IsZero() || order.CreatedAt.IsZero() {
					t.Errorf("%+v %v", order, err)
				}
				return
			}
			if known := wantErr(t, err, openreceive.ErrWalletRejected); known.Status != 502 || known.Retryable {
				t.Errorf("%#v", known)
			}
			if attempts, err := s.engine.Attempts(context.Background(), "order"); err != nil || len(attempts) != 0 {
				t.Errorf("%d attempts were saved: %v", len(attempts), err)
			}
		})
	}
	t.Run("the hash of an earlier invoice", func(t *testing.T) {
		s := newShop(t, dbtest.SQLite(t))
		first := s.sats("one", 5)
		s.wallet.Tamper(func(i *openreceive.Invoice) { i.PaymentHash = first.PaymentHash })
		_, err := s.issue(openreceive.LightningRequest{Reference: "two", Amount: openreceive.Sats(5)})
		wantErr(t, err, openreceive.ErrWalletRejected)
	})
}

// A buyer who paid and comes back after the invoice expired must not get a
// second one.
func TestBeforeASecondInvoiceTheFirstIsChecked(t *testing.T) {
	t.Parallel()
	s := newShop(t, dbtest.SQLite(t))
	first := s.sats("order", 5)
	s.clock.Advance(601 * time.Second)

	s.wallet.SetDown(testkit.Unreachable())
	_, err := s.issue(openreceive.LightningRequest{Reference: "order", Amount: openreceive.Sats(5)})
	if refused := wantErr(t, err, openreceive.ErrEarlierAttempt); refused.Status != 503 || !refused.Retryable {
		t.Errorf("%#v", refused)
	}
	s.wallet.SetDown(nil)

	if err := s.wallet.SettleAt(first.PaymentHash, start.Add(599*time.Second)); err != nil {
		t.Fatal(err)
	}
	_, err = s.issue(openreceive.LightningRequest{Reference: "order", Amount: openreceive.Sats(5)})
	wantErr(t, err, openreceive.ErrAlreadyPaid)
	if s.deliveries("order") != 1 || len(s.wallet.Invoices()) != 1 {
		t.Errorf("%d deliveries, %d invoices", s.deliveries("order"), len(s.wallet.Invoices()))
	}

	// An unpaid one is replaced.
	other := s.sats("other", 5)
	s.clock.Advance(601 * time.Second)
	if next := s.sats("other", 5); next.Reused || next.PaymentHash == other.PaymentHash {
		t.Errorf("%+v", next)
	}
	// Late or not, a payment of either one still counts.
	s.settle(other.PaymentHash)
	if pass := s.look(); pass.Settled != 1 || s.deliveries("other") != 1 {
		t.Errorf("%+v", pass)
	}
}

// skewedShop is a shop whose wallet keeps its own time, ahead of the host's
// clock or behind it.
func skewedShop(t *testing.T, ahead time.Duration) (*shop, *testkit.SwapProvider) {
	t.Helper()
	var wallet *testkit.Wallet
	s, provider := swapShop(t, dbtest.SQLite(t), func(o *openreceive.Options) {
		host := o.Clock
		wallet = testkit.NewWallet(func() time.Time { return host().Add(ahead) })
		o.Wallet = wallet
	})
	s.wallet = wallet
	return s, provider
}

// A wallet whose clock runs three minutes ahead lists an invoice after the
// host's "now". The check before a new attempt still finds it paid.
func TestAPaidInvoiceIsFoundWhenTheWalletsClockRunsAhead(t *testing.T) {
	t.Parallel()
	s, provider := skewedShop(t, 3*time.Minute)
	first := s.sats("order", 20_000)
	if !first.CreatedAt.Equal(start.Add(3 * time.Minute)) {
		t.Fatalf("the invoice was made at %s", first.CreatedAt)
	}
	s.clock.Advance(20 * time.Second)
	s.settle(first.PaymentHash)
	s.clock.Advance(10 * time.Second)
	// The payer comes back before any scan and picks another way to pay.
	_, err := s.engine.CreateSwap(t.Context(), tron("order"))
	wantErr(t, err, openreceive.ErrAlreadyPaid)
	if s.deliveries("order") != 1 || len(s.wallet.Invoices()) != 1 || provider.Calls()["create"] != 0 {
		t.Errorf("%d deliveries, %d invoices, %d swap orders", s.deliveries("order"), len(s.wallet.Invoices()), provider.Calls()["create"])
	}
}

// A payment the check before a new invoice did not see is never lost to it. Here
// the host timed the invoice and the wallet's clock is three minutes behind, so
// the wallet lists the invoice before the time the check starts at. The check
// closes nothing, and the next scheduled pass finds the payment.
func TestAPaymentTheCheckDidNotSeeIsStillFound(t *testing.T) {
	t.Parallel()
	s, _ := skewedShop(t, -3*time.Minute)
	s.wallet.Tamper(func(i *openreceive.Invoice) { i.CreatedAt, i.ExpiresAt = time.Time{}, time.Time{} })
	first := s.sats("order", 5)
	s.clock.Advance(601 * time.Second)
	if err := s.wallet.SettleAt(first.PaymentHash, start.Add(300*time.Second)); err != nil {
		t.Fatal(err)
	}
	if _, err := s.issue(openreceive.LightningRequest{Reference: "order", Amount: openreceive.Sats(5)}); err != nil && !errors.Is(err, openreceive.ErrAlreadyPaid) {
		t.Fatal(describe(err))
	}
	if seen := s.lookup("order", first.PaymentHash); seen.Status != openreceive.Pending && seen.Status != openreceive.Settled {
		t.Fatalf("the check closed the paid invoice as %s %q", seen.Status, seen.StatusReason)
	}
	s.look()
	if seen := s.lookup("order", first.PaymentHash); seen.Status != openreceive.Settled || s.deliveries("order") != 1 {
		t.Errorf("after the next pass it is %s, with %d deliveries", seen.Status, s.deliveries("order"))
	}
}

func TestAWalletThatCannotBeUsed(t *testing.T) {
	t.Parallel()
	for name, c := range map[string]struct {
		methods []string
		kind    error
	}{
		"it can spend":           {[]string{"make_invoice", "list_transactions", "pay_invoice"}, openreceive.ErrWalletCanSpend},
		"it cannot list":         {[]string{"make_invoice"}, openreceive.ErrWalletCannotReceive},
		"it cannot make invoice": {[]string{"list_transactions"}, openreceive.ErrWalletCannotReceive},
	} {
		t.Run(name, func(t *testing.T) {
			s := newShop(t, dbtest.SQLite(t))
			s.wallet.SetMethods(c.methods...)
			_, err := s.issue(openreceive.LightningRequest{Reference: "order", Amount: openreceive.Sats(5)})
			if refused := wantErr(t, err, c.kind); refused.Status != 503 || strings.Contains(refused.Message, "spend") {
				t.Errorf("a payer reads %#v", refused)
			}
			if _, err := s.engine.Preflight(context.Background()); !errors.Is(err, c.kind) {
				t.Errorf("preflight: %v", err)
			}
			if s.wallet.Calls("make_invoice") != 0 {
				t.Error("the wallet was asked for an invoice")
			}
			// A corrected connection works from the next check on.
			s.wallet.SetMethods("make_invoice", "list_transactions")
			if info, err := s.engine.Preflight(context.Background()); err != nil || len(info.Methods) != 2 {
				t.Errorf("%+v %v", info, err)
			}
			s.sats("order", 5)
		})
	}
	t.Run("accepted on request", func(t *testing.T) {
		s := newShop(t, dbtest.SQLite(t), func(o *openreceive.Options) { o.AllowSpendCapableWallet = true })
		s.wallet.SetMethods("make_invoice", "list_transactions", "pay_invoice")
		s.sats("order", 5)
	})
}

func TestAWalletThatIsDownAtFirst(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		s := newShop(t, dbtest.SQLite(t))
		s.wallet.SetDown(testkit.Unreachable())
		ask := func() *openreceive.Error {
			t.Helper()
			_, err := s.issue(openreceive.LightningRequest{Reference: "order", Amount: openreceive.Sats(5)})
			if err == nil {
				return nil
			}
			known := wantErr(t, err, openreceive.ErrWalletUnavailable)
			if known.Status != 503 || !known.Retryable || known.Code != openreceive.CodeWalletUnavailable {
				t.Errorf("%#v", known)
			}
			return known
		}
		// Each failure doubles the wait, up to a minute.
		for _, wait := range []time.Duration{1, 2, 4, 8, 16, 32, 60, 60} {
			before := s.wallet.Calls("get_info")
			ask()
			if made := s.wallet.Calls("get_info") - before; made != 1 {
				t.Fatalf("%d checks before a wait of %d seconds", made, wait)
			}
			time.Sleep(wait*time.Second - time.Millisecond)
			if ask(); s.wallet.Calls("get_info")-before != 1 {
				t.Fatalf("the wallet was checked again within %d seconds", wait)
			}
			time.Sleep(time.Millisecond)
		}
		s.wallet.SetDown(nil)
		// Callers that come together share one check.
		before := s.wallet.Calls("get_info")
		var group sync.WaitGroup
		for range 10 {
			group.Go(func() {
				if known := ask(); known != nil {
					t.Error(known)
				}
			})
		}
		group.Wait()
		if made := s.wallet.Calls("get_info") - before; made != 1 {
			t.Errorf("%d checks for ten callers", made)
		}
		// Once it has passed, an outage fails the calls and not the check.
		s.wallet.SetDown(testkit.Unreachable())
		_, err := s.issue(openreceive.LightningRequest{Reference: "next", Amount: openreceive.Sats(5)})
		wantErr(t, err, openreceive.ErrWalletUnavailable)
		s.wallet.SetDown(nil)
		s.sats("next", 5)
	})
}

func TestExchangeRates(t *testing.T) {
	t.Parallel()
	var primary, fallback int = http.StatusOK, http.StatusOK
	feed := func(status *int, body string) *httptest.Server {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(*status)
			_, _ = io.WriteString(w, body)
		}))
		t.Cleanup(server.Close)
		return server
	}
	one, two := feed(&primary, `{"bitcoin":{"usd":50000,"eur":40000}}`), feed(&fallback, `{"bitcoin":{"usd":49000}}`)
	s := newShop(t, dbtest.SQLite(t), func(o *openreceive.Options) {
		o.PriceSource, o.PriceCurrencies = nil, []string{"usd", " EUR ", "XAF"}
		o.PriceFeedPrimaryURL, o.PriceFeedFallbackURL = one.URL, two.URL
	})
	ctx := context.Background()
	quote, err := s.engine.Quote(ctx, openreceive.Fiat("EUR", "4.00"))
	if err != nil || quote.AmountMsats != 10_000_000 || quote.Source != "primary" {
		t.Fatalf("%+v %v", quote, err)
	}
	if !rates.IsQuoted("XAF") {
		_, err = s.engine.Quote(ctx, openreceive.Fiat("XAF", "4.00"))
		if known := wantErr(t, err, openreceive.ErrCurrencyUnsupported); known.Status != 400 || errors.Is(err, openreceive.ErrInvalidAmount) {
			t.Errorf("%#v", known)
		}
	}
	s.clock.Advance(2 * time.Minute)
	primary = 500
	if quote, err := s.engine.Quote(ctx, openreceive.Fiat("USD", "4.90")); err != nil || quote.AmountMsats != 10_000_000 || quote.Source != "fallback" {
		t.Errorf("%+v %v", quote, err)
	}
	// An old price is good for ten minutes, and no longer.
	s.clock.Advance(9 * time.Minute)
	fallback = 500
	if quote, err := s.engine.Quote(ctx, openreceive.Fiat("USD", "4.90")); err != nil || quote.AmountMsats != 10_000_000 {
		t.Errorf("%+v %v", quote, err)
	}
	s.clock.Advance(2 * time.Minute)
	_, err = s.engine.Quote(ctx, openreceive.Fiat("USD", "4.00"))
	if known := wantErr(t, err, openreceive.ErrRatesUnavailable); known.Status != 503 || !known.Retryable {
		t.Errorf("%#v", known)
	}
	// An order priced in satoshis needs no rate.
	s.sats("order", 5)
}

func TestNoExchangeRates(t *testing.T) {
	t.Parallel()
	s := newShop(t, dbtest.SQLite(t), func(o *openreceive.Options) { o.DisablePrices = true })
	_, err := s.issue(usd("order", "1.00"))
	wantErr(t, err, openreceive.ErrInvalidAmount)
	_, err = s.engine.Rates(context.Background())
	if known := wantErr(t, err, openreceive.ErrCurrencyUnsupported); known.Status != 501 {
		t.Errorf("%#v", known)
	}
	if quote, err := s.engine.Quote(context.Background(), openreceive.Sats(5)); err != nil || quote.AmountMsats != 5000 || quote.Currency != "" {
		t.Errorf("%+v %v", quote, err)
	}
	order, err := s.issue(openreceive.LightningRequest{Reference: "btc", Amount: openreceive.Fiat("BTC", "0.00000005")})
	if err != nil || order.AmountMsats != 5000 || !order.Original.Equal(openreceive.Sats(5)) {
		t.Errorf("%+v %v", order, err)
	}
}

func TestAnAddressCanMakeOnlySoManyInvoices(t *testing.T) {
	t.Parallel()
	var log strings.Builder
	s := newShop(t, dbtest.SQLite(t), func(o *openreceive.Options) {
		o.MintLimit = openreceive.MintLimit{PerHour: 2, PerDay: 3}
		o.Logger = slog.New(slog.NewTextHandler(&log, nil))
	})
	number := 0
	from := func(address string) error {
		number++
		_, err := s.issue(openreceive.LightningRequest{Reference: fmt.Sprintf("order-%d", number), Amount: openreceive.Sats(5), ClientIP: address})
		return err
	}
	refused := func(err error) {
		t.Helper()
		if known := wantErr(t, err, openreceive.ErrRateLimited); known.Status != 429 || known.RetryAfter != time.Minute || !known.Retryable {
			t.Errorf("%#v", known)
		}
	}
	for _, address := range []string{"2001:db8:1:2::1", "2001:db8:1:2::2"} {
		if err := from(address); err != nil {
			t.Fatal(err)
		}
	}
	refused(from("2001:db8:1:2:ffff::3")) // the same network of one customer
	refused(from("2001:db8:1:2:ffff::3"))
	if err := from("203.0.113.9"); err != nil {
		t.Fatal(err)
	}
	// Paying an order again asks for nothing new.
	if _, err := s.issue(openreceive.LightningRequest{Reference: "order-1", Amount: openreceive.Sats(5), ClientIP: "2001:db8:1:2::1"}); err != nil {
		t.Fatal(err)
	}
	s.clock.Advance(time.Hour + time.Second)
	if err := from("2001:db8:1:2::1"); err != nil {
		t.Fatal(err)
	}
	s.clock.Advance(time.Hour + time.Second)
	refused(from("2001:db8:1:2::1")) // the daily limit
	// The application's own proxy stands for every payer, so it is not counted.
	for range 5 {
		if err := from("10.0.0.1"); err != nil {
			t.Fatal(err)
		}
		if err := from(""); err != nil {
			t.Fatal(err)
		}
	}
	for text, times := range map[string]int{"was refused by the limit": 2, "this client address is private": 1, "has no client address": 1} {
		if got := strings.Count(log.String(), text); got != times {
			t.Errorf("%q was logged %d times, want %d", text, got, times)
		}
	}
}

func TestTheApplicationsHooks(t *testing.T) {
	t.Parallel()
	refuse := errors.New("sold out")
	var issued []openreceive.Attempt
	s := newShop(t, dbtest.SQLite(t), func(o *openreceive.Options) {
		o.OnIssued = func(ctx context.Context, tx openreceive.Tx, attempt openreceive.Attempt) error {
			if _, err := tx.ExecContext(ctx, "INSERT INTO deliveries VALUES (?, 'issued', 0)", "issued-"+attempt.Reference); err != nil {
				return err
			}
			if attempt.Reference == "sold-out" {
				return refuse
			}
			issued = append(issued, attempt)
			return nil
		}
	})
	_, err := s.issue(openreceive.LightningRequest{Reference: "sold-out", Amount: openreceive.Sats(5)})
	if !errors.Is(err, refuse) || openreceive.AsError(err).Code != openreceive.CodeConflict {
		t.Errorf("%#v", err)
	}
	if attempts, _ := s.engine.Attempts(context.Background(), "sold-out"); len(attempts) != 0 || s.deliveries("issued-sold-out") != 0 {
		t.Error("a refused attempt left something behind")
	}
	s.sats("order", 5)
	s.sats("order", 5)
	if len(issued) != 1 || s.deliveries("issued-order") != 1 {
		t.Errorf("OnIssued ran %d times", len(issued))
	}

	asked := 0
	request := openreceive.LightningRequest{Reference: "limited", Amount: openreceive.Sats(5), BeforeMint: func(context.Context) error {
		asked++
		return openreceive.RateLimited("Slow down.", 5*time.Second)
	}}
	_, err = s.issue(request)
	if known := wantErr(t, err, openreceive.ErrRateLimited); known.Message != "Slow down." || known.RetryAfter != 5*time.Second {
		t.Errorf("%#v", known)
	}
	request.Reference = "order"
	if _, err := s.issue(request); err != nil || asked != 1 {
		t.Errorf("BeforeMint ran %d times: %v", asked, err)
	}
}

// An OnPaid that panics or fails for ever holds nothing else up.
func TestAHookThatKeepsFailing(t *testing.T) {
	t.Parallel()
	s := newShop(t, dbtest.SQLite(t), func(o *openreceive.Options) {
		deliver := o.OnPaid
		o.OnPaid = func(ctx context.Context, tx openreceive.Tx, paid openreceive.Attempt) error {
			if err := deliver(ctx, tx, paid); err != nil {
				return err
			}
			switch paid.Reference {
			case "panics":
				panic("a nil map")
			case "fails":
				return errors.New("no stock record")
			}
			return nil
		}
		o.AfterPaid = func(context.Context, openreceive.Attempt) { panic("the mail server is down") }
	})
	var orders []openreceive.Checkout
	for _, reference := range []string{"panics", "fails", "works"} {
		order := s.sats(reference, 5)
		orders = append(orders, order)
		s.settle(order.PaymentHash)
	}
	pass := s.look()
	if pass.Settled != 1 || len(pass.Failures) != 2 || s.deliveries("works") != 1 || s.deliveries("panics")+s.deliveries("fails") != 0 {
		t.Fatalf("%+v", pass)
	}
	// Long after the invoices expired the payments are still not given up.
	for range 5 {
		s.clock.Advance(time.Hour)
		late := s.sats(fmt.Sprintf("late-%d", s.clock.Now().Unix()), 5)
		s.settle(late.PaymentHash)
		if pass := s.reconcile(); pass.Settled != 1 || len(pass.Failures) != 2 {
			t.Fatalf("%+v", pass)
		}
	}
	for _, order := range orders[:2] {
		if found := s.lookup(order.Reference, order.PaymentHash); found.Status != openreceive.Pending || found.Paid {
			t.Errorf("%s is %s", order.Reference, found.Status)
		}
	}
	fixed := s.again()
	if pass := fixed.look(); pass.Settled != 2 || fixed.deliveries("panics") != 1 || fixed.deliveries("fails") != 1 {
		t.Errorf("after the fix: %+v", pass)
	}
}

func TestTheWorker(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		s := newShop(t, dbtest.SQLite(t), func(o *openreceive.Options) { o.Clock = nil })
		s.wallet = testkit.NewWallet(nil)
		_ = s.engine.Close()
		s.start(func(o *openreceive.Options) { o.Clock = nil })
		ctx, cancel := context.WithCancel(context.Background())
		ended := make(chan error, 1)
		go func() { ended <- s.engine.Run(ctx) }()
		synctest.Wait()

		order := s.sats("told", 5)
		s.settle(order.PaymentHash)
		if told, err := s.wallet.Notify(order.PaymentHash); told != 1 || err != nil {
			t.Fatal(told, err)
		}
		synctest.Wait()
		if s.deliveries("told") != 1 {
			t.Error("a payment message did not deliver at once")
		}
		silent := s.sats("silent", 5)
		s.settle(silent.PaymentHash)
		time.Sleep(16 * time.Second)
		synctest.Wait()
		if s.deliveries("silent") != 1 {
			t.Error("the regular look did not find the payment")
		}
		cancel()
		if err := <-ended; err != nil {
			t.Error(err)
		}
	})
}

func TestTheWorkerWhileTheWalletIsAway(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		s := newShop(t, dbtest.SQLite(t), func(o *openreceive.Options) { o.Clock = nil })
		_ = s.engine.Close()
		s.wallet = testkit.NewWallet(nil)
		s.start(func(o *openreceive.Options) { o.Clock = nil })
		order := s.sats("order", 5)
		s.wallet.SetDown(testkit.Unreachable())
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		ended := make(chan error, 1)
		go func() { ended <- s.engine.Run(ctx) }()
		time.Sleep(5 * time.Minute)
		tries := s.wallet.Calls("subscribe")
		if tries < 5 || tries > 12 {
			t.Errorf("%d tries to subscribe in five minutes", tries)
		}
		s.wallet.SetDown(nil)
		if err := s.wallet.SettleAt(order.PaymentHash, time.Now()); err != nil {
			t.Fatal(err)
		}
		time.Sleep(time.Minute + 16*time.Second)
		synctest.Wait()
		if s.deliveries("order") != 1 {
			t.Error("the payment was not found once the wallet was back")
		}
		if told, _ := s.wallet.Notify(order.PaymentHash); told != 1 {
			t.Errorf("%d subscriptions are open", told)
		}
		if err := s.engine.Close(); err != nil { // Close ends Run too
			t.Error(err)
		}
		if err := <-ended; err != nil {
			t.Error(err)
		}
	})
}

func TestClosing(t *testing.T) {
	t.Parallel()
	s := newShop(t, dbtest.SQLite(t))
	order := s.sats("order", 5)
	hold, reached := make(chan struct{}), make(chan struct{})
	s.wallet.OnCall(func(method string) {
		if method == "list_transactions" {
			close(reached)
			<-hold
		}
	})
	ended := make(chan error, 1)
	s.clock.Advance(13 * time.Second)
	go func() { _, err := s.engine.Reconcile(context.Background()); ended <- err }()
	<-reached
	closed := make(chan struct{})
	go func() { _ = s.engine.Close(); close(closed) }()
	select {
	case <-closed:
		t.Error("Close did not wait for the call in progress")
	case <-time.After(20 * time.Millisecond):
	}
	close(hold)
	<-closed
	if err := <-ended; err == nil {
		t.Error("the pass Close interrupted reported success")
	}
	ctx := context.Background()
	for name, call := range map[string]func() error{
		"IssueLightning": func() error { _, err := s.engine.IssueLightning(ctx, usd("x", "1.00")); return err },
		"Lookup":         func() error { _, err := s.engine.Lookup(ctx, "order", order.PaymentHash); return err },
		"Attempts":       func() error { _, err := s.engine.Attempts(ctx, "order"); return err },
		"Reconcile":      func() error { _, err := s.engine.Reconcile(ctx); return err },
		"Check":          func() error { _, err := s.engine.Check(ctx, "order", order.PaymentHash); return err },
		"Preflight":      func() error { _, err := s.engine.Preflight(ctx); return err },
		"Quote":          func() error { _, err := s.engine.Quote(ctx, openreceive.Sats(1)); return err },
		"Run":            func() error { return s.engine.Run(ctx) },
	} {
		if err := call(); !errors.Is(err, openreceive.ErrClosed) {
			t.Errorf("%s after Close: %v", name, err)
		}
	}
	if err := s.db.Ping(); err != nil || s.engine.Close() != nil {
		t.Errorf("the database was closed too: %v", err)
	}
}

// A page that polls Check needs no worker, and an outage does not break it.
func TestCheck(t *testing.T) {
	t.Parallel()
	s := newShop(t, dbtest.SQLite(t))
	order := s.sats("order", 5)
	s.settle(order.PaymentHash)
	s.wallet.SetDown(testkit.Unreachable())
	s.clock.Advance(13 * time.Second)
	found, err := s.engine.Check(context.Background(), "order", order.PaymentHash)
	if err != nil || found.Status != openreceive.Pending {
		t.Fatalf("%+v %v", found, err)
	}
	s.wallet.SetDown(nil)
	s.clock.Advance(13 * time.Second)
	if found, err = s.engine.Check(context.Background(), "order", order.PaymentHash); err != nil || !found.Paid {
		t.Fatalf("%+v %v", found, err)
	}
}

// A new code for another wallet: the old wallet's payments stay there, and the
// order's old invoice closes when its time is over.
func TestAnotherWallet(t *testing.T) {
	t.Parallel()
	s := newShop(t, dbtest.SQLite(t))
	old := s.sats("order", 5)
	s.settle(old.PaymentHash)
	next := &shop{t: t, database: s.database, clock: s.clock, wallet: testkit.NewWallet(s.clock.Now), db: s.db}
	next.start()
	next.look()
	if found := next.lookup("order", old.PaymentHash); found.Status != openreceive.Pending {
		t.Fatalf("the attempt is %s before its time is over", found.Status)
	}
	next.clock.Advance(26 * time.Minute)
	next.reconcile()
	if found := next.lookup("order", old.PaymentHash); found.Status != openreceive.Expired || found.StatusReason != "not_found_after_expiry" {
		t.Fatalf("the attempt is %s %q", found.Status, found.StatusReason)
	}
}

func TestSecretsAreNeverPrinted(t *testing.T) {
	t.Parallel()
	secret := strings.Repeat("ab", 32)
	code := "nostr+walletconnect://" + "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798" + "?relay=wss%3A%2F%2Frelay.example.com&secret=" + secret
	options := openreceive.Options{WalletURI: code, SwapURIs: []string{"lightning+swapconnect://ff.example.com/?key=k1&secret=s1"}, Logger: quiet,
		OnPaid: func(context.Context, openreceive.Tx, openreceive.Attempt) error { return nil }}
	var log strings.Builder
	slog.New(slog.NewJSONHandler(&log, nil)).Info("starting", "options", options)
	engine, err := openreceive.New(context.Background(), dbtest.SQLite(t).Open(t), options)
	if err != nil {
		t.Fatal(err)
	}
	defer engine.Close()
	for _, text := range []string{log.String(), fmt.Sprintf("%v %+v %#v %s", options, options, options, options), fmt.Sprintf("%v %+v %#v", engine, engine, engine)} {
		if strings.Contains(text, secret) || strings.Contains(text, "s1") {
			t.Errorf("a secret was printed: %s", text)
		}
	}
	options.WalletURI = strings.Replace(code, "relay=", "relax=", 1)
	_, err = openreceive.New(context.Background(), dbtest.SQLite(t).Open(t), options)
	if refused := wantErr(t, err, openreceive.ErrConfig); strings.Contains(refused.Error()+refused.Detail()+fmt.Sprintf("%#v", refused), secret) {
		t.Errorf("the refusal prints the code: %v", refused)
	}
}
