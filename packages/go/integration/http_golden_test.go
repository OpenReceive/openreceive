package integration

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	openreceive "github.com/OpenReceive/openreceive/packages/go"
	"github.com/OpenReceive/openreceive/packages/go/integration/dbtest"
	"github.com/OpenReceive/openreceive/packages/go/internal/payments"
	"github.com/OpenReceive/openreceive/packages/go/internal/storage"
	"github.com/OpenReceive/openreceive/packages/go/internal/swap"
	"github.com/OpenReceive/openreceive/packages/go/internal/swaptest"
	"github.com/OpenReceive/openreceive/packages/go/internal/vectors"
	"github.com/OpenReceive/openreceive/packages/go/openreceivehttp"
	"github.com/OpenReceive/openreceive/packages/go/testkit"
)

// goldenVector is one file of spec/test-vectors/http-golden.
type goldenVector struct {
	Name    string
	Schema  int `json:"schema_version"`
	Handler string
	Request struct {
		Method      string
		Path        string
		Body        json.RawMessage
		BodyBytes   int     `json:"body_bytes"`
		ContentType *string `json:"content_type"`
		Headers     map[string]string
	}
	Setup struct {
		ProviderOrder *swap.Order `json:"provider_order"`
	}
	Expected struct {
		Status  int
		Headers map[string]string
		Body    map[string]any
	}
}

const (
	goldenReference = "order-golden-settled"
	goldenNow       = 1000
)

var (
	goldenHash = strings.Repeat("7f", 32)
	goldenOld  = strings.Repeat("6e", 32)
	goldenRow  = openreceive.Transaction{
		Type: "incoming", PaymentHash: goldenHash, State: "settled", AmountMsats: 1000,
		CreatedAt: time.Unix(900, 0), ExpiresAt: time.Unix(1500, 0), SettledAt: time.Unix(950, 0),
	}
	errFixture = errors.New("a failure the vector asks for")
)

// goldenWallet has one paid invoice, or refuses to be read at all.
type goldenWallet struct {
	*testkit.Wallet
	t      *testing.T
	paid   bool
	closed bool
}

func (w goldenWallet) MakeInvoice(context.Context, openreceive.InvoiceRequest) (openreceive.Invoice, error) {
	w.t.Error("the wallet was asked for an invoice")
	return openreceive.Invoice{}, errFixture
}

func (w goldenWallet) ListTransactions(_ context.Context, query openreceive.TransactionQuery) (openreceive.TransactionPage, error) {
	if w.closed {
		w.t.Error("a request without the gate read the wallet")
	}
	if !w.paid || query.Offset > 0 {
		return openreceive.TransactionPage{}, nil
	}
	return openreceive.TransactionPage{Transactions: []openreceive.Transaction{goldenRow}}, nil
}

// goldenShop is the setup a vector names, made with the real engine, the real
// handler and a real database.
type goldenShop struct {
	*shop
	store   *storage.Store
	options openreceivehttp.Options
}

func (g *goldenShop) seed(checkout payments.Checkout, recovery *swap.Recovery) {
	g.t.Helper()
	_, err := g.store.Commit(g.t.Context(), storage.Insert{Checkout: checkout, Swap: recovery}, func(context.Context, storage.Tx, payments.Record) error { return nil })
	if err != nil {
		g.t.Fatal(err)
	}
}

func (g *goldenShop) markPaid() {
	g.t.Helper()
	_, err := g.store.Settle(g.t.Context(), goldenHash, 950, func(context.Context, storage.Tx, payments.Record) error { return nil })
	if err != nil {
		g.t.Fatal(err)
	}
}

// closeGate is another process that is reading the wallet now.
func (g *goldenShop) closeGate() {
	g.t.Helper()
	if _, _, claimed, err := g.store.ClaimGate(g.t.Context(), goldenNow, 2, payments.LeaseSeconds); err != nil || !claimed {
		g.t.Fatalf("the gate was not claimed: %v", err)
	}
}

func newGoldenShop(t *testing.T, vector goldenVector) http.Handler {
	g := &goldenShop{options: openreceivehttp.Options{
		Authorize: func(*http.Request, openreceivehttp.Call) (bool, error) { return true, nil },
		AmountFor: func(context.Context, string) (openreceivehttp.Order, error) {
			return openreceivehttp.Order{Amount: openreceive.Sats(1)}, nil
		},
		Logger: quiet,
	}}
	checkout := payments.Checkout{
		Reference: goldenReference, PaymentHash: goldenHash, Bolt11: "lnbcgoldensettled", AmountMsats: 1000, CreatedAt: 900, ExpiresAt: 1500,
	}
	var wallet openreceive.Wallet
	var setup func()
	var refuseIssue error
	var provider *swaptest.Server
	switch vector.Handler {
	case "", "default":
	case "described":
		g.options.AmountFor = func(context.Context, string) (openreceivehttp.Order, error) {
			return openreceivehttp.Order{Amount: openreceive.Sats(1), Description: "2 kg Ataulfo mangoes"}, nil
		}
	case "rate_limited":
		g.options.RateLimit = func(*http.Request, openreceivehttp.Call) error { return openreceive.ErrRateLimited }
	case "rate_limit_hook_message":
		g.options.RateLimit = func(_ *http.Request, call openreceivehttp.Call) error {
			if call.Action != openreceivehttp.CreateCheckout {
				return nil
			}
			return openreceive.RateLimited("You have several unpaid coin payments open. Pay one of them, or pay with Lightning.", 0)
		}
	case "hook_refused":
		refuseIssue = errFixture
	case "live_attempt_conflict":
		refuseIssue = openreceive.NewError(openreceive.CodeConflict, "An unpaid checkout for this payment method is already in progress for this reference.")
	case "swap_provider_refused", "swap_weight_budget_exhausted":
		provider = swaptest.New(t, "ff.io")
		provider.Answer("create", swaptest.Refusal("Order could not be created"))
		if vector.Handler == "swap_weight_budget_exhausted" {
			setup = func() {
				for openreceive.AsError(second(g.engine.CreateSwap(t.Context(), tron("earlier")))).Status == http.StatusBadGateway {
				}
			}
		}
	case "settled_check":
		wallet, setup = goldenWallet{t: t, paid: true}, func() { g.seed(checkout, nil) }
	case "repository_ownership":
		setup = func() { g.seed(checkout, nil) }
	case "repository_gate_busy":
		wallet = goldenWallet{t: t, closed: true}
		setup = func() {
			g.seed(checkout, nil)
			g.markPaid()
			other := checkout
			other.Reference, other.PaymentHash = "pending-gate", strings.Repeat("8f", 32)
			g.seed(other, nil)
			g.closeGate()
		}
	case "repository_pending_gate_busy":
		wallet = goldenWallet{t: t, closed: true}
		setup = func() { g.seed(checkout, nil); g.closeGate() }
	case "repository_paid_elsewhere":
		wallet = goldenWallet{t: t, closed: true}
		setup = func() {
			older := checkout
			older.PaymentHash, older.Bolt11, older.CreatedAt, older.ExpiresAt = goldenOld, "lnbcgoldenolder", 870, 1030
			g.seed(older, nil)
			g.seed(checkout, nil)
			g.markPaid()
			g.closeGate()
		}
	case "repository_unseen_payment":
		wallet = goldenWallet{t: t, paid: true}
		setup = func() { checkout.ExpiresAt = 1030; g.seed(checkout, nil); g.closeGate() }
	case "repository_failed_settlement":
		wallet = goldenWallet{t: t, paid: true}
		setup = func() { g.seed(checkout, nil); g.setRefuse(errFixture) }
	case "repository_failed_create":
		setup = func() {
			if _, err := g.db.Exec("CREATE TRIGGER fail_attempt BEFORE INSERT ON openreceive_payments BEGIN SELECT RAISE(ABORT, 'storage fixture'); END"); err != nil {
				t.Fatal(err)
			}
		}
	case "repository_swap_status", "repository_swap_refund":
		if vector.Setup.ProviderOrder == nil {
			t.Fatal("the vector has no provider order")
		}
		setup = func() {
			g.seed(checkout, &swap.Recovery{Version: swap.RecoveryVersion, ProviderOrder: *vector.Setup.ProviderOrder})
		}
	default:
		t.Fatalf("the vector asks for %q, which this test does not set up", vector.Handler)
	}
	g.shop = newShop(t, dbtest.SQLite(t), func(o *openreceive.Options) {
		clock := testkit.NewClock(time.Unix(goldenNow, 0))
		o.Clock, o.Wallet = clock.Now, testkit.NewWallet(clock.Now)
		if wallet != nil {
			golden := wallet.(goldenWallet)
			golden.Wallet = testkit.NewWallet(clock.Now)
			o.Wallet = golden
		}
		if refuseIssue != nil {
			o.OnIssued = func(context.Context, openreceive.Tx, openreceive.Attempt) error { return refuseIssue }
		}
		if provider != nil {
			o.SwapURIs, o.HTTPClient = []string{provider.URI()}, provider.Client()
		}
		if vector.Setup.ProviderOrder != nil {
			o.SwapProviders = []openreceive.SwapProvider{&goldenProvider{t: t, token: vector.Setup.ProviderOrder.ProviderToken, state: "refund_required"}}
		}
	})
	store, err := storage.Open(t.Context(), g.db, "", "", "", func() int64 { return goldenNow }, quiet)
	if err != nil {
		t.Fatal(err)
	}
	g.store = store
	if setup != nil {
		setup()
	}
	handler, err := openreceivehttp.New(g.engine, g.options)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { g.effects(vector) })
	return handler
}

// effects checks what a case leaves in the database.
func (g *goldenShop) effects(vector goldenVector) {
	record, err := g.store.Attempt(context.Background(), goldenHash)
	if err != nil {
		g.t.Error(err)
		return
	}
	switch vector.Handler {
	case "repository_failed_settlement":
		if record.Status != "pending" || g.deliveries(goldenReference) != 0 {
			g.t.Errorf("a payment whose delivery failed is %s with %d deliveries", record.Status, g.deliveries(goldenReference))
		}
	case "repository_unseen_payment":
		attempts, _ := g.engine.Attempts(context.Background(), goldenReference)
		if record.Status != "settled" || record.PaidAt != 950 || g.deliveries(goldenReference) != 1 || len(attempts) != 1 {
			g.t.Errorf("the unseen payment is %+v with %d deliveries and %d attempts", record, g.deliveries(goldenReference), len(attempts))
		}
	}
}

func second[T any](_ T, err error) error { return err }

type goldenProvider struct {
	openreceive.SwapProvider
	t     *testing.T
	token string
	state string
}

func (p *goldenProvider) Name() string { return "fixedfloat" }

func (p *goldenProvider) Assets(context.Context) ([]openreceive.SwapAsset, error) { return nil, nil }

func (p *goldenProvider) OrderStatus(_ context.Context, order openreceive.SwapOrder) (openreceive.SwapOrder, error) {
	if order.Token != p.token {
		p.t.Errorf("asked with the token %q", order.Token)
	}
	order.State = p.state
	return order, nil
}

func (p *goldenProvider) Refund(_ context.Context, order openreceive.SwapOrder, _ string) error {
	p.state = "refund_pending"
	return nil
}

func TestHTTPGoldenVectors(t *testing.T) {
	t.Parallel()
	placeholders := map[string]struct {
		Type, Pattern, Prefix string
		Minimum               float64
	}{}
	vectors.Load(t, "http-golden/PLACEHOLDERS.json", &placeholders)
	files, err := filepath.Glob(vectors.Path(t, "http-golden", "*.json"))
	if err != nil || len(files) < 32 {
		t.Fatalf("%d files, %v", len(files), err)
	}
	var match func(t *testing.T, at string, got, want any)
	match = func(t *testing.T, at string, got, want any) {
		t.Helper()
		switch want := want.(type) {
		case string:
			rule, isRule := placeholders[want]
			if !isRule {
				break
			}
			text, isText := got.(string)
			number, isNumber := got.(float64)
			ok := rule.Type == "integer" && isNumber && number == float64(int64(number)) && number >= rule.Minimum ||
				rule.Prefix != "" && isText && strings.HasPrefix(text, rule.Prefix) ||
				rule.Pattern != "" && isText && regexp.MustCompile("^(?:"+rule.Pattern+")$").MatchString(text)
			if !ok {
				t.Errorf("%s: %v is no %s", at, got, want)
			}
			return
		case map[string]any:
			object, _ := got.(map[string]any)
			for name := range object {
				if _, wanted := want[name]; !wanted {
					t.Errorf("%s.%s: %v is too much", at, name, object[name])
				}
			}
			for name, value := range want {
				if _, sent := object[name]; !sent {
					t.Errorf("%s.%s: missing", at, name)
					continue
				}
				match(t, at+"."+name, object[name], value)
			}
			return
		case []any:
			list, isList := got.([]any)
			if !isList || len(list) != len(want) {
				t.Errorf("%s: got %v, want %v", at, got, want)
				return
			}
			for i := range want {
				match(t, at, list[i], want[i])
			}
			return
		}
		if got != want {
			t.Errorf("%s: got %v, want %v", at, got, want)
		}
	}
	var seen []string
	for _, file := range files {
		if filepath.Base(file) == "PLACEHOLDERS.json" {
			continue
		}
		data, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		var vector goldenVector
		if err := json.Unmarshal(data, &vector); err != nil || vector.Schema != 2 {
			t.Fatalf("%s: schema %d, %v", file, vector.Schema, err)
		}
		seen = append(seen, vector.Name)
		t.Run(strings.TrimSuffix(filepath.Base(file), ".json"), func(t *testing.T) {
			t.Parallel()
			handler := newGoldenShop(t, vector)
			body := []byte(vector.Request.Body)
			if vector.Request.BodyBytes > 0 {
				body = bytes.Repeat([]byte("x"), vector.Request.BodyBytes)
			}
			request := httptest.NewRequest(vector.Request.Method, vector.Request.Path, bytes.NewReader(body))
			request.Header.Set("Content-Type", "application/json")
			if vector.Request.ContentType != nil {
				request.Header.Set("Content-Type", *vector.Request.ContentType)
			}
			for name, value := range vector.Request.Headers {
				request.Header.Set(name, value)
			}
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, request)
			if response.Code != vector.Expected.Status {
				t.Fatalf("status %d, want %d: %s", response.Code, vector.Expected.Status, response.Body)
			}
			for name, want := range vector.Expected.Headers {
				match(t, "header "+name, response.Header().Get(name), want)
			}
			var got map[string]any
			if err := json.Unmarshal(response.Body.Bytes(), &got); err != nil {
				t.Fatalf("%s: %v", response.Body, err)
			}
			want := vector.Expected.Body
			if vector.Handler == "settled_check" {
				// The vector is for a handler without a database, which cannot know
				// that the order is paid. This engine always has one, and says so the
				// way the repository cases ask for.
				want["paid"] = map[string]any{"payment_hash": goldenHash, "rail": "lightning", "bolt11": "lnbcgoldensettled", "paid_at": float64(950)}
			}
			match(t, "body", got, want)
			if order := vector.Setup.ProviderOrder; order != nil && strings.Contains(response.Body.String(), order.ProviderToken) {
				t.Error("the answer holds the provider's token")
			}
		})
	}
	if slices.Sort(seen); len(slices.Compact(seen)) != 31 {
		t.Errorf("%d cases, want the 31 of the contract", len(seen))
	}
}
