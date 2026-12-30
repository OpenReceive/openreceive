package integration

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	openreceive "github.com/OpenReceive/openreceive/packages/go"
	"github.com/OpenReceive/openreceive/packages/go/integration/dbtest"
	"github.com/OpenReceive/openreceive/packages/go/internal/swaptest"
	"github.com/OpenReceive/openreceive/packages/go/testkit"
)

const refundAddress = "TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf"

func swapShop(t *testing.T, database *dbtest.Database, change ...func(*openreceive.Options)) (*shop, *testkit.SwapProvider) {
	t.Helper()
	var provider *testkit.SwapProvider
	s := newShop(t, database, append([]func(*openreceive.Options){func(o *openreceive.Options) {
		provider = testkit.NewSwapProvider(o.Clock)
		o.SwapProviders = []openreceive.SwapProvider{provider}
	}}, change...)...)
	return s, provider
}

func tron(reference string) openreceive.SwapRequest {
	return openreceive.SwapRequest{Asset: "USDT_TRON", LightningRequest: openreceive.LightningRequest{Reference: reference, Amount: openreceive.Sats(20_000)}}
}

// TestASwapIsPaidByTheWalletAndNotByTheProvider follows one swap to the end.
func TestASwapIsPaidByTheWalletAndNotByTheProvider(t *testing.T) {
	t.Parallel()
	dbtest.Each(t, func(t *testing.T, database *dbtest.Database) {
		s, provider := swapShop(t, database)
		made, err := s.engine.CreateSwap(t.Context(), tron("order"))
		if err != nil {
			t.Fatal(describe(err))
		}
		if made.Reused || made.PayInAsset != "USDT_TRON" || made.Provider != "fixedfloat" || made.ProviderOrderID != "testkit-swap-1" ||
			made.DepositAddress != "T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb" || made.DepositAmount != "1.05" || made.ProviderState != "awaiting_deposit" ||
			made.Status != openreceive.Pending || made.AmountMsats != 20_000_000 {
			t.Fatalf("%+v", made)
		}
		// The payer has 15 minutes, and the invoice behind it lives for 30.
		if !made.DepositExpiresAt.Equal(start.Add(15*time.Minute)) || !made.ExpiresAt.Equal(made.DepositExpiresAt) {
			t.Errorf("deposit until %s, attempt until %s", made.DepositExpiresAt, made.ExpiresAt)
		}
		if invoice := s.wallet.Invoices()[0]; !invoice.ExpiresAt.Equal(start.Add(30 * time.Minute)) {
			t.Errorf("the invoice expires at %s", invoice.ExpiresAt)
		}
		// Another process shows the same address, and a Lightning invoice beside it.
		other := s.again(func(o *openreceive.Options) { o.SwapProviders = []openreceive.SwapProvider{provider} })
		same, err := other.engine.CreateSwap(t.Context(), tron("order"))
		if err != nil || !same.Reused || same.PaymentHash != made.PaymentHash || same.DepositAddress != made.DepositAddress {
			t.Fatalf("%+v %v", same, err)
		}
		direct, err := other.issue(openreceive.LightningRequest{Reference: "order", Amount: openreceive.Sats(20_000)})
		if err != nil || direct.Reused || direct.PaymentHash == made.PaymentHash {
			t.Fatalf("%+v %v", direct, err)
		}

		if err := provider.Script("USDT_TRON", "confirming", "completed"); err != nil {
			t.Fatal(err)
		}
		for _, state := range []string{"confirming", "completed", "completed"} {
			now, err := s.engine.SwapStatus(t.Context(), "order", made.PaymentHash)
			if err != nil || now.ProviderState != state || now.DepositTxID != "testkit-deposit-tx" || (state == "completed") != (now.PayoutTxID != "") {
				t.Fatalf("%+v %v, want %s", now, err, state)
			}
		}
		// The provider is done. The order is not paid before the wallet says so.
		s.look()
		if found, err := s.engine.Lookup(t.Context(), "order", made.PaymentHash); err != nil || found.Paid || found.Status != openreceive.Pending || len(s.paidOrders()) != 0 {
			t.Fatalf("the provider's word paid the order: %+v %v", found, err)
		}
		s.settle(made.PaymentHash)
		s.look()
		paid := s.paidOrders()
		if len(paid) != 1 || paid[0].PaymentHash != made.PaymentHash || paid[0].PayInAsset != "USDT_TRON" {
			t.Fatalf("OnPaid was given %+v", paid)
		}
		if _, err := s.engine.CreateSwap(t.Context(), tron("order")); !errors.Is(err, openreceive.ErrAlreadyPaid) {
			t.Errorf("a new swap for a paid order: %v", err)
		}
	})
}

func TestTheProvidersTokenStaysInTheDatabase(t *testing.T) {
	t.Parallel()
	s, provider := swapShop(t, dbtest.SQLite(t))
	made, err := s.engine.CreateSwap(t.Context(), tron("order"))
	if err != nil {
		t.Fatal(err)
	}
	var saved string
	if err := s.db.QueryRow("SELECT swap_data FROM openreceive_payments").Scan(&saved); err != nil || !strings.Contains(saved, "testkit-token-1") {
		t.Fatalf("saved %s, %v", saved, err)
	}
	provider.SetDown(errors.New("dial with testkit-token-1"))
	_, failure := s.engine.SwapStatus(t.Context(), "order", made.PaymentHash)
	provider.SetDown(nil)
	attempts, err := s.engine.Attempts(t.Context(), "order")
	if err != nil {
		t.Fatal(err)
	}
	for name, printed := range map[string]string{"the swap": sprint(made), "the attempts": sprint(attempts), "the error": failure.Error()} {
		if strings.Contains(printed, "testkit-token") {
			t.Errorf("%s holds the token: %s", name, printed)
		}
	}
}

// TestCallersAtOnceShareOneSwap also proves that a payer can never see two
// deposit addresses for one order and asset.
func TestCallersAtOnceShareOneSwap(t *testing.T) {
	t.Parallel()
	dbtest.Each(t, func(t *testing.T, database *dbtest.Database) {
		s, provider := swapShop(t, database)
		other := s.again(func(o *openreceive.Options) { o.SwapProviders = []openreceive.SwapProvider{provider} })
		var mu sync.Mutex
		var seen []string
		var group sync.WaitGroup
		for i := range 12 {
			group.Go(func() {
				made, err := []*shop{s, other}[i%2].engine.CreateSwap(t.Context(), tron("order"))
				if err != nil {
					t.Error(describe(err))
				}
				mu.Lock()
				defer mu.Unlock()
				seen = append(seen, made.ProviderOrderID)
			})
		}
		group.Wait()
		if len(slices.Compact(seen)) != 1 || provider.Calls()["create"] != 1 {
			t.Errorf("payers saw %v after %d orders", seen, provider.Calls()["create"])
		}
	})
}

func TestARefund(t *testing.T) {
	t.Parallel()
	s, provider := swapShop(t, dbtest.SQLite(t))
	made, err := s.engine.CreateSwap(t.Context(), tron("order"))
	if err != nil {
		t.Fatal(err)
	}
	refund := func(address string) (openreceive.Swap, error) {
		return s.engine.RefundSwap(t.Context(), "order", made.PaymentHash, address)
	}
	if _, err := refund(refundAddress); openreceive.AsError(err).Status != http.StatusConflict {
		t.Errorf("a refund before anything went wrong: %v", err)
	}
	if err := provider.RequireRefund(made.ProviderOrderID); err != nil {
		t.Fatal(err)
	}
	for name, address := range map[string]string{
		"nothing": " ", "one wrong character": "TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBg", "another network": "0x1111111111111111111111111111111111111111", "a novel": strings.Repeat("T", 301),
	} {
		if _, err := refund(address); openreceive.AsError(err).Status != http.StatusBadRequest {
			t.Errorf("%s: %v", name, err)
		}
	}
	if asked := provider.Refunds(); len(asked) != 0 {
		t.Fatalf("refunds %v", asked)
	}
	back, err := refund(" " + refundAddress + " ")
	if err != nil || back.ProviderState != "refund_pending" {
		t.Fatalf("%+v %v", back, err)
	}
	if asked := provider.Refunds(); len(asked) != 1 || asked[0] != (testkit.SwapRefund{ProviderOrderID: "testkit-swap-1", Address: refundAddress}) {
		t.Errorf("refunds %v", asked)
	}
	// A second press asks for nothing.
	if _, err := refund(refundAddress); openreceive.AsError(err).Status != http.StatusConflict || len(provider.Refunds()) != 1 {
		t.Errorf("a second refund: %v after %v", err, provider.Refunds())
	}
	if err := provider.Script(made.ProviderOrderID, "refunded"); err != nil {
		t.Fatal(err)
	}
	if done, err := s.engine.SwapStatus(t.Context(), "order", made.PaymentHash); err != nil || done.ProviderState != "refunded" || done.RefundTxID != "testkit-refund-tx" {
		t.Errorf("%+v %v", done, err)
	}
}

func TestASwapBelongsToItsOrder(t *testing.T) {
	t.Parallel()
	s, provider := swapShop(t, dbtest.SQLite(t))
	made, err := s.engine.CreateSwap(t.Context(), tron("order"))
	if err != nil {
		t.Fatal(err)
	}
	direct, err := s.issue(openreceive.LightningRequest{Reference: "order", Amount: openreceive.Sats(20_000)})
	if err != nil {
		t.Fatal(err)
	}
	for name, asked := range map[string][2]string{
		"another order": {"else", made.PaymentHash}, "an unknown hash": {"order", strings.Repeat("a", 64)}, "a Lightning invoice": {"order", direct.PaymentHash},
	} {
		if _, err := s.engine.SwapStatus(t.Context(), asked[0], asked[1]); !errors.Is(err, openreceive.ErrAttemptNotFound) {
			t.Errorf("%s: status: %v", name, err)
		}
		if _, err := s.engine.RefundSwap(t.Context(), asked[0], asked[1], refundAddress); !errors.Is(err, openreceive.ErrAttemptNotFound) {
			t.Errorf("%s: refund: %v", name, err)
		}
	}
	if calls := provider.Calls()["status"]; calls != 0 {
		t.Errorf("the provider was asked %d times", calls)
	}
	// The saved swap belongs to its provider. Another one is never asked.
	backup := testkit.NewSwapProvider(s.clock.Now).Named("backup")
	other := s.again(func(o *openreceive.Options) { o.SwapProviders = []openreceive.SwapProvider{backup} })
	if _, err := other.engine.SwapStatus(t.Context(), "order", made.PaymentHash); !errors.Is(err, openreceive.ErrSwapUnavailable) || backup.Calls()["status"] != 0 {
		t.Errorf("a swap of a provider that is gone: %v", err)
	}
	// Its payment is found all the same.
	s.settle(made.PaymentHash)
	other.look()
	if found, err := other.engine.Lookup(t.Context(), "order", made.PaymentHash); err != nil || !found.Paid {
		t.Errorf("%+v %v", found, err)
	}
}

func TestOneProviderAnswersForAll(t *testing.T) {
	t.Parallel()
	first, second := testkit.NewSwapProvider(nil).Named("first"), testkit.NewSwapProvider(nil).Named("second")
	s := newShop(t, dbtest.SQLite(t), func(o *openreceive.Options) {
		first, second = testkit.NewSwapProvider(o.Clock).Named("first"), testkit.NewSwapProvider(o.Clock).Named("second")
		o.SwapProviders = []openreceive.SwapProvider{first, second}
	})
	offered := func() (string, openreceive.PaymentMethod) {
		t.Helper()
		methods, err := s.engine.PaymentMethods(t.Context(), openreceive.Fiat("USD", "1.00"))
		if err != nil || len(methods) != 7 {
			t.Fatalf("%v %v", methods, err)
		}
		return methods[0].Provider, methods[0]
	}
	if name, method := offered(); name != "first" || !method.Available || method.Asset != "SOL_SOL" || method.Label != "SOL" || method.Network != "Solana" || method.MaximumPayAmount != "5000" {
		t.Errorf("%+v", method)
	}
	first.SetDown(testkit.SwapFailure(openreceive.SwapUnreachable))
	if name, _ := offered(); name != "second" {
		t.Errorf("%s stood in", name)
	}
	made, err := s.engine.CreateSwap(t.Context(), tron("order"))
	if err != nil || made.Provider != "second" {
		t.Fatalf("%+v %v", made, err)
	}
	second.SetDown(testkit.SwapFailure(openreceive.SwapUnreachable))
	if name, method := offered(); name != "" || method.Available || method.Reason != "provider_unreachable" {
		t.Errorf("%+v", method)
	}
	invoices := s.wallet.Calls("make_invoice")
	_, err = s.engine.CreateSwap(t.Context(), tron("another"))
	if refused := wantErr(t, err, openreceive.ErrSwapUnavailable); refused.Status != 503 || !refused.Retryable || s.wallet.Calls("make_invoice") != invoices {
		t.Errorf("%#v", refused)
	}
	// Lightning does not need them.
	if _, err := s.issue(usd("another", "1.00")); err != nil {
		t.Error(err)
	}
}

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(request *http.Request) (*http.Response, error) { return f(request) }

// The quote and the order follow the provider whose coins the payer was shown.
// A provider's currency list is kept for a day, so a list that answers does not
// say that the provider is there now: its rates have to answer too.
func TestTheQuoteAndTheOrderFollowTheProviderThePayerWasShown(t *testing.T) {
	t.Parallel()
	gone := swaptest.Answer{Status: 503, Body: "upstream error"}
	for name, lost := range map[string][]string{
		"its rates are down": {"rates"},
		"it is down":         {"ccies", "rates", "create", "price", "order"},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			primary, backup := swaptest.New(t, "primary.test"), swaptest.New(t, "backup.test")
			s := newShop(t, dbtest.SQLite(t), func(o *openreceive.Options) {
				o.SwapURIs = []string{primary.URI(), backup.URI()}
				o.HTTPClient = &http.Client{Transport: roundTrip(func(request *http.Request) (*http.Response, error) {
					if request.URL.Host == "backup.test" {
						return backup.Client().Transport.RoundTrip(request)
					}
					return primary.Client().Transport.RoundTrip(request)
				})}
			})
			quote := func() openreceive.SwapQuote {
				t.Helper()
				quoted, err := s.engine.QuoteSwap(t.Context(), openreceive.Sats(20_000), "USDT_TRON")
				if err != nil || !quoted.Available {
					t.Fatalf("%+v %v", quoted, err)
				}
				return quoted
			}
			if first := quote(); first.Provider != "primary-test" || len(backup.Calls()) != 0 {
				t.Fatalf("%+v, and the backup was asked %v", first, backup.Calls())
			}
			for _, call := range lost {
				primary.Answer(call, gone)
			}
			s.clock.Advance(time.Hour) // the rates are due again; the currency list is not
			methods, err := s.engine.PaymentMethods(t.Context(), openreceive.Sats(20_000))
			if err != nil {
				t.Fatal(err)
			}
			shown := methods[slices.IndexFunc(methods, func(m openreceive.PaymentMethod) bool { return m.Asset == "USDT_TRON" })]
			if shown.Provider != "backup-test" || !shown.Available {
				t.Fatalf("the payer was shown %+v", shown)
			}
			if quoted := quote(); quoted.Provider != "backup-test" {
				t.Errorf("the quote came from %s", quoted.Provider)
			}
			made, err := s.engine.CreateSwap(t.Context(), tron("order"))
			if err != nil || made.Provider != "backup-test" || primary.Calls()["create"] != 0 || backup.Calls()["create"] != 1 {
				t.Fatalf("%+v %v; the primary was asked for %d orders", made, err, primary.Calls()["create"])
			}
			// Back again: the primary takes the next quote once its rates are due.
			primary.Answer("rates", swaptest.Answer{Body: swaptest.Rates})
			s.clock.Advance(time.Hour)
			if quoted := quote(); quoted.Provider != "primary-test" {
				t.Errorf("the primary is back, and the quote came from %s", quoted.Provider)
			}
		})
	}
}

func TestSwapsThatAreNotConfigured(t *testing.T) {
	t.Parallel()
	s := newShop(t, dbtest.SQLite(t))
	if methods, err := s.engine.PaymentMethods(t.Context(), openreceive.Sats(5)); err != nil || len(methods) != 0 {
		t.Errorf("%v %v", methods, err)
	}
	if _, err := s.engine.CreateSwap(t.Context(), tron("order")); !errors.Is(err, openreceive.ErrSwapUnavailable) || s.wallet.Calls("make_invoice") != 0 {
		t.Errorf("%v", err)
	}
	doge := tron("order")
	doge.Asset = "DOGE_DOGE"
	if _, err := s.engine.CreateSwap(t.Context(), doge); openreceive.AsError(err).Code != openreceive.CodeInvalidRequest {
		t.Errorf("%v", err)
	}
}

// TestAFailedProviderCall drives the built-in client against a strict provider.
func TestAFailedProviderCall(t *testing.T) {
	t.Parallel()
	for name, c := range map[string]struct {
		answer    swaptest.Answer
		status    int
		message   string
		retryable bool
	}{
		"refused":   {swaptest.Refusal("Order could not be created"), 502, "The swap provider refused this request.", false},
		"a 429":     {swaptest.Answer{Status: 429}, 503, "The swap provider is rate limited. Please try again shortly.", true},
		"an outage": {swaptest.Answer{Status: 502, Body: "bad gateway"}, 503, "The swap provider is temporarily unreachable. Please try again shortly.", true},
		// An order nobody could pay, or get a refund from, is never shown.
		"a broken address": {swaptest.Data(strings.Replace(swaptest.Order("NEW", 4_102_444_800, ""), "xuWwb", "xuWwc", 1)), 502, "The swap provider refused this request.", false},
		"an old order":     {swaptest.Data(swaptest.Order("NEW", 1_000_000_000, "")), 502, "The swap provider refused this request.", false},
		"no amount":        {swaptest.Data(strings.Replace(swaptest.Order("NEW", 4_102_444_800, ""), `"1.05"`, `"0"`, 1)), 502, "The swap provider refused this request.", false},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			server := swaptest.New(t, "swap.test")
			var log bytes.Buffer
			s := newShop(t, dbtest.SQLite(t), func(o *openreceive.Options) {
				o.SwapURIs, o.HTTPClient = []string{server.URI()}, server.Client()
				o.Logger = slog.New(slog.NewTextHandler(&log, nil))
			})
			server.Answer("create", c.answer)
			_, err := s.engine.CreateSwap(t.Context(), tron("order"))
			refused := wantErr(t, err, openreceive.ErrSwapUnavailable)
			if refused.Status != c.status || refused.Message != c.message || refused.Retryable != c.retryable || refused.Code != openreceive.CodeInternal {
				t.Errorf("%#v", refused)
			}
			if attempts, err := s.engine.Attempts(t.Context(), "order"); err != nil || len(attempts) != 0 {
				t.Errorf("%d attempts were saved: %v", len(attempts), err)
			}
			if name == "refused" && !strings.Contains(log.String(), "Order could not be created") {
				t.Errorf("the operator cannot read why: %s", log.String())
			}
			if strings.Contains(log.String(), "synthetic") {
				t.Errorf("a credential is in the log: %s", log.String())
			}
			server.Answer("create", swaptest.Data(swaptest.Order("NEW", start.Add(10*time.Minute).Unix(), "")))
			s.clock.Advance(time.Minute)
			made, err := s.engine.CreateSwap(t.Context(), tron("order"))
			if err != nil || made.DepositAddress != swaptest.TronAddress || made.Fee == nil {
				t.Fatalf("%+v %v", made, err)
			}
		})
	}
}

func TestAHeldBackSwapMakesNoInvoice(t *testing.T) {
	t.Parallel()
	server := swaptest.New(t, "ff.io")
	var log bytes.Buffer
	s := newShop(t, dbtest.SQLite(t), func(o *openreceive.Options) {
		o.SwapURIs, o.HTTPClient = []string{server.URI()}, server.Client()
		o.Logger = slog.New(slog.NewTextHandler(&log, nil))
	})
	server.Answer("create", swaptest.Refusal("no"))
	for range 3 {
		if _, err := s.engine.CreateSwap(t.Context(), tron("order")); openreceive.AsError(err).Status != 502 {
			t.Fatal(describe(err))
		}
	}
	invoices := s.wallet.Calls("make_invoice")
	for range 5 {
		_, err := s.engine.CreateSwap(t.Context(), tron("order"))
		if refused := openreceive.AsError(err); refused.Message != "The swap provider is rate limited. Please try again shortly." || refused.RetryAfter != time.Minute {
			t.Fatalf("%#v", refused)
		}
	}
	if s.wallet.Calls("make_invoice") != invoices || server.Calls()["create"] != 3 {
		t.Errorf("%d more invoices, %d orders", s.wallet.Calls("make_invoice")-invoices, server.Calls()["create"])
	}
	if lines := strings.Count(log.String(), "this process held back"); lines != 1 {
		t.Errorf("the log says it %d times", lines)
	}
}

func TestAnInvoiceTooShortForASwap(t *testing.T) {
	t.Parallel()
	s, provider := swapShop(t, dbtest.SQLite(t))
	s.wallet.Tamper(func(i *openreceive.Invoice) { i.ExpiresAt = i.CreatedAt.Add(10 * time.Minute) })
	if _, err := s.engine.CreateSwap(t.Context(), tron("order")); !errors.Is(err, openreceive.ErrWalletRejected) || provider.Calls()["create"] != 0 {
		t.Errorf("%v after %d orders", err, provider.Calls()["create"])
	}
}

func TestALateDepositPaysTheOrder(t *testing.T) {
	t.Parallel()
	s, provider := swapShop(t, dbtest.SQLite(t))
	made, err := s.engine.CreateSwap(t.Context(), tron("order"))
	if err != nil {
		t.Fatal(err)
	}
	// The deposit window is over, and a new address is shown.
	s.clock.Advance(16 * time.Minute)
	next, err := s.engine.CreateSwap(context.Background(), tron("order"))
	if err != nil || next.Reused || next.PaymentHash == made.PaymentHash || provider.Calls()["create"] != 2 {
		t.Fatalf("%+v %v", next, err)
	}
	// The provider pays the first invoice in its last minutes.
	s.clock.Advance(10 * time.Minute)
	s.settle(made.PaymentHash)
	s.look()
	if paid := s.paidOrders(); len(paid) != 1 || paid[0].PaymentHash != made.PaymentHash {
		t.Fatalf("OnPaid was given %+v", paid)
	}
	if found, err := s.engine.Lookup(t.Context(), "order", next.PaymentHash); err != nil || !found.Paid || found.PaidBy.PaymentHash != made.PaymentHash {
		t.Errorf("%+v %v", found, err)
	}
}

func TestProvidersThatCannotBeUsed(t *testing.T) {
	t.Parallel()
	database := dbtest.SQLite(t)
	db := database.Open(t)
	twice := testkit.NewSwapProvider(nil)
	for name, change := range map[string]func(*openreceive.Options){
		"a broken code": func(o *openreceive.Options) {
			o.SwapURIs = []string{"lightning+swapconnect://swap.test/?key=synthetic-key"}
		},
		"the same twice": func(o *openreceive.Options) {
			o.SwapProviders = []openreceive.SwapProvider{twice, twice}
		},
		"nil": func(o *openreceive.Options) { o.SwapProviders = []openreceive.SwapProvider{nil} },
		"a bad name": func(o *openreceive.Options) {
			o.SwapProviders = []openreceive.SwapProvider{testkit.NewSwapProvider(nil).Named("Ünï")}
		},
		"both kinds": func(o *openreceive.Options) {
			o.SwapURIs = []string{"lightning+swapconnect://swap.test/?key=synthetic-key&secret=synthetic-secret"}
			o.SwapProviders = []openreceive.SwapProvider{twice}
		},
	} {
		options := openreceive.Options{Wallet: testkit.NewWallet(nil), OnPaid: func(context.Context, openreceive.Tx, openreceive.Attempt) error { return nil }}
		change(&options)
		_, err := openreceive.New(t.Context(), db, options)
		if refused := wantErr(t, err, openreceive.ErrConfig); strings.Contains(refused.Message+refused.Detail(), "synthetic") {
			t.Errorf("%s: %s", name, refused.Message)
		}
	}
}

func sprint(value any) string { return fmt.Sprintf("%v %+v %#v", value, value, value) }
