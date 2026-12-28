package openreceive

import (
	"cmp"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/OpenReceive/openreceive/packages/go/internal/nwc"
	"github.com/OpenReceive/openreceive/packages/go/internal/payments"
	"github.com/OpenReceive/openreceive/packages/go/internal/storage"
)

// Dialect is the SQL the application's database speaks.
type Dialect string

// The dialects this module is tested with. MySQL covers MariaDB.
const (
	SQLite   Dialect = Dialect(storage.SQLite)
	Postgres Dialect = Dialect(storage.Postgres)
	MySQL    Dialect = Dialect(storage.MySQL)
)

// MintLimit caps how many new invoices one client address can ask for. The zero
// value sets no limit. Attempts are counted in the database, so all processes
// share the count.
type MintLimit struct {
	PerHour int
	PerDay  int
}

// Options configures an Engine. WalletURI (or Wallet) and OnPaid are required.
//
// WalletURI and SwapURIs are secrets. Read them from the server's environment
// and keep them out of browsers, apps, logs and source control. Printing an
// Options value never shows them.
type Options struct {
	// WalletURI is a receive-only Nostr Wallet Connect code. A code that could
	// spend is refused.
	WalletURI string
	// Wallet replaces the built-in wallet client. Set it or WalletURI.
	Wallet Wallet
	// AllowSpendCapableWallet accepts a connection that can spend. Whoever finds
	// such a code can empty the wallet.
	AllowSpendCapableWallet bool

	// OnPaid delivers a paid order. It runs once for each order, inside the
	// transaction that records the payment, so what it writes through tx is
	// saved together with the payment or not at all. Returning an error rolls
	// both back, and a later pass tries again.
	//
	// Do database work only, through tx, and return soon: the order's lock is
	// held, and ctx ends after 30 seconds. With a one-connection pool, using the
	// *sql.DB here would wait for itself. A message, a receipt or a call to
	// another service belongs in AfterPaid, or in an outbox row written here.
	OnPaid func(ctx context.Context, tx Tx, paid Attempt) error
	// OnIssued runs inside the transaction that saves a new attempt, before its
	// invoice is shown to anyone. An error refuses the attempt.
	OnIssued func(ctx context.Context, tx Tx, issued Attempt) error
	// AfterPaid runs after a paid order was committed. It runs at most once: a
	// process that stops at that moment never calls it.
	AfterPaid func(ctx context.Context, paid Attempt)

	// Dialect is found out from the database when it is empty.
	Dialect Dialect
	// PaymentsTable and MetaTable default to openreceive_payments and
	// openreceive_meta.
	PaymentsTable string
	MetaTable     string

	// PriceCurrencies lists the currencies the application prices in. The
	// default is USD. Prices in satoshis or BTC need no entry.
	PriceCurrencies []string
	// PriceSource replaces the built-in exchange-rate feeds.
	PriceSource PriceSource
	// DisablePrices turns exchange rates off, for an application that prices in
	// satoshis only.
	DisablePrices bool
	// PriceFeedPrimaryURL and PriceFeedFallbackURL replace the addresses of the
	// built-in feeds.
	PriceFeedPrimaryURL  string
	PriceFeedFallbackURL string

	// SwapURIs are Lightning Swap Connect codes: the provider to use, and an
	// optional one for when that is down. With one of them a payer can send
	// USDT, USDC, SOL or ETH, and the provider pays the Lightning invoice.
	SwapURIs []string
	// SwapProviders replaces the built-in provider client. Set it or SwapURIs.
	SwapProviders []SwapProvider

	// MintLimit caps new invoices for each client address.
	MintLimit MintLimit
	// MinReconcileInterval is the least time between two looks at the wallet, in
	// all processes together. It is 3 seconds at least, and grows by itself when
	// no invoice is new.
	MinReconcileInterval time.Duration
	// WorkerInterval is how often [Engine.Run] looks at the wallet. The default
	// is 15 seconds.
	WorkerInterval time.Duration

	// Logger receives operator messages, without credentials or invoices. The
	// default is slog.Default().
	Logger *slog.Logger
	// Clock replaces time.Now for payment times, in tests.
	Clock func() time.Time
	// HTTPClient makes the outgoing connections: its proxy and TLS settings
	// apply to the wallet's relay, the price feeds and the swap provider.
	HTTPClient *http.Client
}

// Format prints which options are set and never a secret.
func (o Options) Format(state fmt.State, _ rune) {
	_, _ = fmt.Fprintf(state, "openreceive.Options{WalletURI:%t Wallet:%t SwapURIs:%d SwapProviders:%d Dialect:%q PriceCurrencies:%v}",
		o.WalletURI != "", o.Wallet != nil, len(o.SwapURIs), len(o.SwapProviders), string(o.Dialect), o.PriceCurrencies)
}

// LogValue logs an Options value without its secrets.
func (o Options) LogValue() slog.Value { return slog.StringValue(fmt.Sprint(o)) }

// Engine takes payments for one application. Make one with [New] and share it:
// it is safe for concurrent use, and any number of processes can run one over
// the same database.
type Engine struct {
	options Options
	store   *storage.Store
	wallet  *guard
	prices  *prices
	swaps   *swaps
	log     *slog.Logger
	limits  limiter
	repair  repair

	closing context.Context
	close   context.CancelFunc
	mu      sync.Mutex
	closed  bool
	active  sync.WaitGroup
}

// Format prints an Engine without its configuration.
func (e *Engine) Format(state fmt.State, _ rune) { _, _ = io.WriteString(state, "openreceive.Engine") }

// New checks the options and the database's tables and returns an Engine. It
// makes no network call: a wallet that is down does not stop the application
// from starting. Call [Engine.Preflight] to check the wallet at once.
//
// The database stays the application's own. New does not migrate it, change its
// settings or close it.
func New(ctx context.Context, db *sql.DB, options Options) (*Engine, error) {
	configuration := func(message string, cause error) (*Engine, error) {
		return nil, newError(CodeInvalidRequest, message, ErrConfig).because(cause)
	}
	if db == nil {
		return configuration("New needs the application's *sql.DB.", nil)
	}
	if options.OnPaid == nil {
		return configuration("Options.OnPaid is required: it delivers the paid order.", nil)
	}
	if options.MintLimit.PerHour < 0 || options.MintLimit.PerDay < 0 || options.MinReconcileInterval < 0 || options.WorkerInterval < 0 {
		return configuration("Limits and intervals in Options cannot be negative.", nil)
	}
	engine := &Engine{options: options, log: cmp.Or(options.Logger, slog.Default())}
	port, err := options.walletPort()
	if err != nil {
		return configuration("The wallet connection is not usable: "+err.Error(), nil)
	}
	engine.wallet = &guard{port: port, allowSpend: options.AllowSpendCapableWallet, log: engine.log}
	if engine.prices, err = newPrices(options, engine.now); err != nil {
		return configuration(err.Error(), nil)
	}
	if engine.swaps, err = newSwaps(options, engine.now, engine.log); err != nil {
		return configuration(err.Error(), nil)
	}
	engine.store, err = storage.Open(ctx, db, storage.Dialect(options.Dialect), options.PaymentsTable, options.MetaTable, engine.now, engine.log)
	if err != nil {
		return configuration("The database cannot be used: "+err.Error(), err)
	}
	switch err := engine.store.CheckSchema(ctx); {
	case errors.Is(err, storage.ErrNotMigrated):
		return nil, newError(CodeInternal, "The OpenReceive tables are missing. Apply the SQL from openreceive.Migration with your migration tool.", ErrNotMigrated).because(err)
	case errors.Is(err, storage.ErrSchemaTooNew):
		return nil, newError(CodeInternal, "The OpenReceive tables were made by a newer release. Upgrade this module.", ErrSchemaTooNew).because(err)
	case err != nil:
		return nil, storageError(err)
	}
	engine.closing, engine.close = context.WithCancel(context.Background())
	return engine, nil
}

func (o Options) walletPort() (walletPort, error) {
	switch {
	case o.WalletURI == "" && o.Wallet == nil:
		return nil, errors.New("set Options.WalletURI to a receive-only code, which you can get at " + nwc.CodeHelpURL)
	case o.WalletURI != "" && o.Wallet != nil:
		return nil, errors.New("set Options.WalletURI or Options.Wallet, not both")
	case o.Wallet != nil:
		return customWallet{o.Wallet}, nil
	}
	connection, err := nwc.ParseURI(o.WalletURI)
	if err != nil {
		return nil, err
	}
	client, err := nwc.NewClient(connection, o.HTTPClient, 0)
	if err != nil {
		return nil, err
	}
	return nwcWallet{client}, nil
}

// Preflight asks the wallet now whether it can receive and whether it can
// spend. A deployment check or a start-up script calls it. Without it the first
// checkout makes the same check.
func (e *Engine) Preflight(ctx context.Context) (WalletInfo, error) {
	ctx, done, err := e.begin(ctx)
	if err != nil {
		return WalletInfo{}, err
	}
	defer done()
	info, failure := e.wallet.preflight(ctx)
	if failure != nil {
		return WalletInfo(info), failure
	}
	return WalletInfo(info), nil
}

// Close stops [Engine.Run] and calls in progress and waits for them. It leaves
// the database open.
func (e *Engine) Close() error {
	e.mu.Lock()
	e.closed = true
	e.mu.Unlock()
	e.close()
	e.active.Wait()
	return nil
}

// begin ties a call to the Engine's life. done has to be called.
func (e *Engine) begin(ctx context.Context) (_ context.Context, done func(), err error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.closed {
		return nil, nil, newError(CodeInternal, "The payment service is shutting down.", ErrClosed)
	}
	e.active.Add(1)
	ctx, cancel := context.WithCancel(ctx)
	stop := context.AfterFunc(e.closing, cancel)
	return ctx, func() {
		stop()
		cancel()
		e.active.Done()
	}, nil
}

func (e *Engine) now() int64 {
	if e.options.Clock != nil {
		return e.options.Clock().Unix()
	}
	return time.Now().Unix()
}

const (
	storageFailed   = "Payment storage is unavailable. Please try again in a moment."
	storageWithheld = "Payment storage is unavailable; payer instructions were withheld. Please retry."
)

func storageError(err error) *Error { return retryableOutage(storageFailed, ErrStorage, err) }

// Attempts lists the attempts of an order, newest first. An order nobody tried
// to pay has none.
func (e *Engine) Attempts(ctx context.Context, reference string) ([]Attempt, error) {
	records, err := e.records(ctx, reference)
	if err != nil {
		return nil, err
	}
	attempts := make([]Attempt, len(records))
	for i, record := range records {
		attempts[i] = attemptOf(record)
	}
	return attempts, nil
}

// Lookup reads one attempt and whether its order is paid, from the database
// alone. It asks no wallet, so call it as often as a page polls. The hash has to
// belong to the reference: any other pair is [ErrAttemptNotFound].
//
// It does not check who is asking. The application does that first.
func (e *Engine) Lookup(ctx context.Context, reference, paymentHash string) (Lookup, error) {
	records, err := e.records(ctx, reference)
	if err != nil {
		return Lookup{}, err
	}
	record := payments.Find(records, paymentHash)
	if record == nil {
		return Lookup{}, attemptNotFound()
	}
	found := Lookup{Attempt: attemptOf(*record)}
	if paid := payments.Paid(records); paid != nil {
		by := attemptOf(*paid)
		found.Paid, found.PaidBy = true, &by
	}
	return found, nil
}

func (e *Engine) records(ctx context.Context, reference string) ([]payments.Record, error) {
	ctx, done, err := e.begin(ctx)
	if err != nil {
		return nil, err
	}
	defer done()
	records, err := e.store.Attempts(ctx, reference)
	if err != nil {
		return nil, storageError(err)
	}
	return records, nil
}

func attemptNotFound() *Error {
	return newError(CodeNotFound, "Payment attempt not found for this reference.", ErrAttemptNotFound)
}

// currencies normalizes a configured list.
func currencies(list []string) ([]string, error) {
	var codes []string
	for _, currency := range list {
		code := strings.ToUpper(strings.TrimSpace(currency))
		if !isCurrencyCode(code) {
			return nil, fmt.Errorf("Options.PriceCurrencies: %.20q is not a three-letter currency code", currency)
		}
		if !slices.Contains(codes, code) {
			codes = append(codes, code)
		}
	}
	if len(codes) == 0 {
		codes = []string{"USD"}
	}
	return codes, nil
}
