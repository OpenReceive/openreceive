package integration

import (
	"context"
	"database/sql"
	"errors"
	"io"
	"log/slog"
	"sync"
	"testing"
	"time"

	openreceive "github.com/OpenReceive/openreceive/packages/go"
	"github.com/OpenReceive/openreceive/packages/go/integration/dbtest"
	"github.com/OpenReceive/openreceive/packages/go/testkit"
)

// shop is a small application with one table of its own: a row in deliveries is
// one delivered order. Two shops over one database are two processes.
type shop struct {
	t        *testing.T
	database *dbtest.Database
	db       *sql.DB
	wallet   *testkit.Wallet
	clock    *testkit.Clock
	engine   *openreceive.Engine

	mu sync.Mutex
	// refuse, when set, makes OnPaid fail after it has written the delivery.
	refuse error
	paid   []openreceive.Attempt
	after  []openreceive.Attempt
	// onPaid and onIssued, when set, replace what the shop does.
	onPaid, onIssued hook
}

type hook func(context.Context, openreceive.Tx, openreceive.Attempt) error

func (s *shop) setOnPaid(run hook) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.onPaid = run
}

func (s *shop) setOnIssued(run hook) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.onIssued = run
}

var start = time.Date(2030, 1, 1, 0, 0, 0, 0, time.UTC)

var quiet = slog.New(slog.NewTextHandler(io.Discard, nil))

func newShop(t *testing.T, database *dbtest.Database, change ...func(*openreceive.Options)) *shop {
	t.Helper()
	clock := testkit.NewClock(start)
	first := &shop{t: t, database: database, clock: clock, wallet: testkit.NewWallet(clock.Now), db: database.Open(t)}
	if _, err := first.db.Exec("CREATE TABLE deliveries (reference VARCHAR(255) PRIMARY KEY, payment_hash VARCHAR(64) NOT NULL, amount_msats BIGINT NOT NULL)"); err != nil {
		t.Fatal(err)
	}
	first.start(change...)
	return first
}

// again is a second process over the same database and wallet.
func (s *shop) again(change ...func(*openreceive.Options)) *shop {
	s.t.Helper()
	other := &shop{t: s.t, database: s.database, clock: s.clock, wallet: s.wallet, db: s.database.Open(s.t)}
	other.start(change...)
	return other
}

func (s *shop) start(change ...func(*openreceive.Options)) {
	s.t.Helper()
	options := openreceive.Options{
		Wallet: s.wallet, Clock: s.clock.Now, PriceSource: testkit.Prices{}, Logger: quiet,
		OnPaid: func(ctx context.Context, tx openreceive.Tx, paid openreceive.Attempt) error {
			s.mu.Lock()
			run := s.onPaid
			s.mu.Unlock()
			if run == nil {
				run = s.deliver
			}
			return run(ctx, tx, paid)
		},
		OnIssued: func(ctx context.Context, tx openreceive.Tx, issued openreceive.Attempt) error {
			s.mu.Lock()
			run := s.onIssued
			s.mu.Unlock()
			if run == nil {
				return nil
			}
			return run(ctx, tx, issued)
		},
		AfterPaid: func(_ context.Context, paid openreceive.Attempt) {
			s.mu.Lock()
			defer s.mu.Unlock()
			s.after = append(s.after, paid)
		},
	}
	for _, apply := range change {
		apply(&options)
	}
	engine, err := openreceive.New(context.Background(), s.db, options)
	if err != nil {
		s.t.Fatal(err)
	}
	s.t.Cleanup(func() { _ = engine.Close() })
	s.engine = engine
}

func (s *shop) deliver(ctx context.Context, tx openreceive.Tx, paid openreceive.Attempt) error {
	_, err := tx.ExecContext(ctx, s.database.Bind("INSERT INTO deliveries (reference, payment_hash, amount_msats) VALUES (?, ?, ?)"),
		paid.Reference, paid.PaymentHash, paid.AmountMsats)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.refuse != nil {
		return s.refuse
	}
	s.paid = append(s.paid, paid)
	return nil
}

func (s *shop) setRefuse(err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.refuse = err
}

func (s *shop) paidOrders() []openreceive.Attempt {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]openreceive.Attempt(nil), s.paid...)
}

func (s *shop) sats(reference string, sats int64) openreceive.Checkout {
	s.t.Helper()
	checkout, err := s.engine.IssueLightning(context.Background(), openreceive.LightningRequest{Reference: reference, Amount: openreceive.Sats(sats)})
	if err != nil {
		s.t.Fatal(err)
	}
	return checkout
}

func (s *shop) reconcile() openreceive.Pass {
	s.t.Helper()
	pass, err := s.engine.Reconcile(context.Background())
	if err != nil {
		s.t.Fatal(err)
	}
	return pass
}

// look moves past the gate's rest and reconciles.
func (s *shop) look() openreceive.Pass {
	s.t.Helper()
	s.clock.Advance(13 * time.Second)
	return s.reconcile()
}

func (s *shop) lookup(reference, hash string) openreceive.Lookup {
	s.t.Helper()
	found, err := s.engine.Lookup(context.Background(), reference, hash)
	if err != nil {
		s.t.Fatal(err)
	}
	return found
}

func (s *shop) deliveries(reference string) int {
	s.t.Helper()
	var count int
	if err := s.db.QueryRow(s.database.Bind("SELECT COUNT(*) FROM deliveries WHERE reference = ?"), reference).Scan(&count); err != nil {
		s.t.Fatal(err)
	}
	return count
}

func (s *shop) settle(hash string) {
	s.t.Helper()
	if err := s.wallet.Settle(hash); err != nil {
		s.t.Fatal(err)
	}
}

func wantErr(t *testing.T, err, want error) *openreceive.Error {
	t.Helper()
	if !errors.Is(err, want) {
		t.Fatalf("got %v, want %v", err, want)
	}
	var known *openreceive.Error
	if !errors.As(err, &known) {
		t.Fatalf("%v is not an *openreceive.Error", err)
	}
	return known
}

// describe adds the detail an operator would read in the log.
func describe(err error) string {
	return err.Error() + " (" + openreceive.AsError(err).Detail() + ")"
}
