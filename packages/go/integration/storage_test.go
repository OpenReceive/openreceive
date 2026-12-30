package integration

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	openreceive "github.com/OpenReceive/openreceive/packages/go"
	"github.com/OpenReceive/openreceive/packages/go/integration/dbtest"
	"github.com/OpenReceive/openreceive/packages/go/integration/rawwallet"
	"github.com/OpenReceive/openreceive/packages/go/internal/nwc"
	"github.com/OpenReceive/openreceive/packages/go/internal/payments"
	"github.com/OpenReceive/openreceive/packages/go/internal/storage"
	"github.com/OpenReceive/openreceive/packages/go/internal/swap"
	"github.com/OpenReceive/openreceive/packages/go/internal/vectors"
	"github.com/OpenReceive/openreceive/packages/go/testkit"
)

func checkout(reference string, id, createdAt, expiresAt int64) payments.Checkout {
	return payments.Checkout{
		Reference: reference, PaymentHash: rawwallet.Hash(id), Bolt11: fmt.Sprintf("lnbc-%d", id), AmountMsats: 1000,
		CreatedAt: createdAt, CreatedAtSource: payments.FromWallet, ExpiresAt: expiresAt,
	}
}

func TestAnAttemptIsStoredOnceAndOneIsLive(t *testing.T) {
	t.Parallel()
	dbtest.Each(t, func(t *testing.T, database *dbtest.Database) {
		ctx, l := context.Background(), newLedger(t, database, 1000)
		store := l.store()
		first := storage.Insert{Checkout: checkout("order-1", 1, 1000, 1600), ClientIP: "203.0.113.9"}
		for range 2 { // a retry of the same attempt changes nothing
			saved, err := store.Commit(ctx, first, nil)
			if err != nil || saved.Status != payments.Pending || saved.Checkout != first.Checkout || saved.ExpiresAt != 1600 {
				t.Fatalf("%+v %v", saved, err)
			}
		}
		if _, err := store.Commit(ctx, storage.Insert{Checkout: checkout("order-2", 1, 1000, 1600)}, nil); !errors.Is(err, storage.ErrHashTaken) {
			t.Errorf("another order took the hash: %v", err)
		}
		var live *storage.LiveError
		if _, err := store.Commit(ctx, storage.Insert{Checkout: checkout("order-1", 2, 1000, 1600)}, nil); !errors.As(err, &live) || live.Winner.PaymentHash != rawwallet.Hash(1) {
			t.Errorf("a second live attempt: %v", err)
		}
		// Another rail is another way to pay the same order.
		recovery := &swap.Recovery{Version: 1, ProviderOrder: swap.Order{Provider: "p", ProviderOrderID: "1", ProviderToken: "t", PayInAsset: "USDT_TRON", ExpiresAt: 1500}}
		saved, err := store.Commit(ctx, storage.Insert{Checkout: checkout("order-1", 3, 1000, 2800), Swap: recovery}, nil)
		if err != nil || saved.ExpiresAt != 1500 || saved.Rail() != "USDT_TRON" {
			t.Fatalf("%+v %v", saved, err)
		}
		// Sixty seconds before its end an attempt is replaced, and still watched.
		l.now = 1540
		if _, err := store.Commit(ctx, storage.Insert{Checkout: checkout("order-1", 4, 1540, 2140)}, nil); err != nil {
			t.Fatal(err)
		}
		l.wantStatus(rawwallet.Hash(1), payments.Pending, payments.ReasonSuperseded)
		records, err := store.Attempts(ctx, "order-1")
		if err != nil || len(records) != 3 || records[0].PaymentHash != rawwallet.Hash(4) {
			t.Fatalf("%d attempts: %v", len(records), err)
		}
		if records[1].Swap == nil || records[1].Swap.ProviderOrder != recovery.ProviderOrder {
			t.Errorf("the provider's order came back as %+v", records[1].Swap)
		}
	})
}

// Two invoices of one order can both be paid. Whatever the order they arrive
// in, the first one found delivers, and the other is recorded and delivers
// nothing.
func TestTwoPaidAttemptsOfOneOrderDeliverOnce(t *testing.T) {
	t.Parallel()
	dbtest.Each(t, func(t *testing.T, database *dbtest.Database) {
		for _, order := range [][2]int64{{1, 2}, {2, 1}} {
			t.Run(fmt.Sprint(order), func(t *testing.T) {
				ctx, l := context.Background(), newLedger(t, database, 1000)
				store, reference := l.store(), fmt.Sprintf("order-%d", order[0])
				base := order[0] * 10
				for i, created := range []int64{1000, 1540} {
					l.now = created
					if _, err := store.Commit(ctx, storage.Insert{Checkout: checkout(reference, base+int64(i)+1, created, created+600)}, nil); err != nil {
						t.Fatal(err)
					}
				}
				delivered := 0
				settle := func(id, at int64) storage.Outcome {
					outcome, err := store.Settle(ctx, rawwallet.Hash(base+id), at, func(context.Context, storage.Tx, payments.Record) error { delivered++; return nil })
					if err != nil {
						t.Fatal(err)
					}
					return outcome
				}
				if first := settle(order[0], 1550); !first.First || !first.Settled {
					t.Errorf("the first payment: %+v", first)
				}
				if second := settle(order[1], 1560); second.First || !second.Settled || second.Record.StatusReason != payments.ReasonDuplicateSettlement {
					t.Errorf("the second payment: %+v", second)
				}
				if again := settle(order[0], 1999); again.First || !again.Settled {
					t.Errorf("the same payment again: %+v", again)
				}
				if got := l.attempt(rawwallet.Hash(base + order[0])); got.PaidAt != 1550 || delivered != 1 {
					t.Errorf("paid at %d, delivered %d times", got.PaidAt, delivered)
				}
				for _, status := range []string{payments.Expired, payments.Failed, payments.Attention} {
					if err := store.Close(ctx, rawwallet.Hash(base+order[0]), status, "stale", 2000); err != nil {
						t.Fatal(err)
					}
				}
				l.wantStatus(rawwallet.Hash(base+order[0]), payments.Settled, "")
				if _, err := store.Commit(ctx, storage.Insert{Checkout: checkout(reference, base+9, 1560, 2160)}, nil); !errors.Is(err, storage.ErrPaid) {
					t.Errorf("a paid order took a new attempt: %v", err)
				}
				records, err := store.Attempts(ctx, reference)
				if paid := payments.Paid(records); err != nil || paid == nil || paid.PaymentHash != rawwallet.Hash(base+order[0]) {
					t.Errorf("the order was paid by %+v: %v", paid, err)
				}
			})
		}
	})
}

func TestRateLimitWindowVectors(t *testing.T) {
	t.Parallel()
	var file struct {
		Column string `json:"column"`
		Cases  []struct {
			Name    string `json:"name"`
			Window  int64  `json:"window_seconds"`
			Now     int64  `json:"now"`
			Attempt struct {
				InsertedAt int64 `json:"inserted_at"`
				CreatedAt  int64 `json:"created_at"`
				UpdatedAt  int64 `json:"updated_at"`
			} `json:"attempt"`
			Expected struct {
				Counted bool `json:"counted"`
			} `json:"expected"`
		} `json:"cases"`
	}
	vectors.Load(t, "rate-limit-window.json", &file)
	if file.Column != "inserted_at" || len(file.Cases) == 0 {
		t.Fatalf("the vectors decide on %s and have %d cases", file.Column, len(file.Cases))
	}
	dbtest.Each(t, func(t *testing.T, database *dbtest.Database) {
		for i, c := range file.Cases {
			l, address := newLedger(t, database, c.Attempt.InsertedAt), fmt.Sprintf("203.0.113.%d", i)
			hash := rawwallet.Hash(int64(i + 1))
			_, err := l.store().Commit(context.Background(), storage.Insert{
				Checkout: checkout(fmt.Sprintf("limit-%d", i), int64(i+1), c.Attempt.CreatedAt, c.Now+600), ClientIP: address,
			}, nil)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := l.db.Exec(database.Bind("UPDATE openreceive_payments SET updated_at = ? WHERE payment_hash = ?"), c.Attempt.UpdatedAt, hash); err != nil {
				t.Fatal(err)
			}
			count, err := l.store().CountFrom(context.Background(), address, c.Now-c.Window)
			if err != nil || (count == 1) != c.Expected.Counted {
				t.Errorf("%s: counted %d (%v)", c.Name, count, err)
			}
		}
	})
}

func TestTheTablesAreChecked(t *testing.T) {
	t.Parallel()
	dbtest.Each(t, func(t *testing.T, database *dbtest.Database) {
		ctx, db := context.Background(), database.Open(t)
		start := func(payments, meta string) error {
			engine, err := openreceive.New(ctx, db, openreceive.Options{
				Wallet: testkit.NewWallet(nil), Logger: quiet, PaymentsTable: payments, MetaTable: meta,
				OnPaid: func(context.Context, openreceive.Tx, openreceive.Attempt) error { return nil },
			})
			if err == nil {
				_ = engine.Close()
			}
			return err
		}
		if err := start("", ""); err != nil {
			t.Fatal(err)
		}
		wantErr(t, start("shop_payments", "shop_meta"), openreceive.ErrNotMigrated)
		statements, err := openreceive.Migration(database.Dialect, "shop_payments", "shop_meta")
		if err != nil {
			t.Fatal(err)
		}
		for _, statement := range statements {
			if _, err := db.Exec(statement); err != nil {
				t.Fatal(err)
			}
		}
		if err := start("shop_payments", "shop_meta"); err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec("UPDATE openreceive_meta SET value = '2'"); err != nil {
			t.Fatal(err)
		}
		wantErr(t, start("", ""), openreceive.ErrSchemaTooNew)
		if _, err := db.Exec("DELETE FROM openreceive_meta"); err != nil {
			t.Fatal(err)
		}
		if err := start("", ""); err != nil {
			t.Errorf("a missing version marker stopped the engine: %v", err)
		}
		if err := start("payments; DROP TABLE x", ""); !errors.Is(err, openreceive.ErrConfig) {
			t.Errorf("an unsafe table name gave %v", err)
		}
	})
}

// A database that compares text without regard to case must not give one order
// the invoice of another.
func TestReferencesDifferByCase(t *testing.T) {
	t.Parallel()
	dbtest.Each(t, func(t *testing.T, database *dbtest.Database) {
		s := newShop(t, database)
		if database.Dialect == openreceive.MySQL {
			// What an ORM's own table may look like.
			if _, err := s.db.Exec("ALTER TABLE openreceive_payments MODIFY reference VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL"); err != nil {
				t.Fatal(err)
			}
		}
		upper, lower := s.sats("Order-A", 10), s.sats("order-a", 20)
		if upper.PaymentHash == lower.PaymentHash || lower.AmountMsats != 20_000 {
			t.Fatal("two orders share an invoice")
		}
		if _, err := s.engine.Lookup(context.Background(), "order-a", upper.PaymentHash); !errors.Is(err, openreceive.ErrAttemptNotFound) {
			t.Errorf("one order can read the other's attempt: %v", err)
		}
		s.settle(upper.PaymentHash)
		s.look()
		if s.lookup("order-a", lower.PaymentHash).Paid || !s.lookup("Order-A", upper.PaymentHash).Paid {
			t.Error("the payment went to the wrong order")
		}
	})
}

// No transaction may be open while the wallet is asked. With a pool of one
// connection, a query during a wallet call would wait for ever if one were.
func TestOneConnectionIsEnoughAndIsFreeDuringWalletCalls(t *testing.T) {
	t.Parallel()
	dbtest.Each(t, func(t *testing.T, database *dbtest.Database) {
		s := newShop(t, database)
		one := &shop{t: t, database: database, clock: s.clock, wallet: s.wallet, db: database.OpenOne(t)}
		one.start(func(options *openreceive.Options) {
			options.OnIssued = func(ctx context.Context, tx openreceive.Tx, issued openreceive.Attempt) error {
				var count int
				return tx.QueryRowContext(ctx, "SELECT COUNT(*) FROM deliveries").Scan(&count)
			}
		})
		var asked atomic.Int64
		s.wallet.OnCall(func(method string) {
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			asked.Add(1)
			if err := one.db.PingContext(ctx); err != nil {
				t.Errorf("the only connection was in use during %s: %v", method, err)
				return
			}
			if _, err := one.db.ExecContext(ctx, "UPDATE deliveries SET amount_msats = amount_msats"); err != nil {
				t.Errorf("the database was locked during %s: %v", method, err)
			}
		})
		var group sync.WaitGroup
		for i := range 8 {
			group.Go(func() {
				reference := fmt.Sprintf("order-%d", i%2)
				if _, err := one.engine.IssueLightning(context.Background(), openreceive.LightningRequest{Reference: reference, Amount: openreceive.Sats(7)}); err != nil {
					t.Error(describe(err))
				}
			})
		}
		group.Wait()
		for _, invoice := range s.wallet.Invoices() {
			s.settle(invoice.PaymentHash)
		}
		if pass := one.look(); pass.Settled != 2 || one.deliveries("order-0") != 1 || one.deliveries("order-1") != 1 {
			t.Errorf("%+v", pass)
		}
		if asked.Load() < 4 {
			t.Errorf("the wallet was asked %d times", asked.Load())
		}
	})
}

// Many buyers, several processes, payments arriving in between: every order is
// delivered once and none is lost.
func TestManyOrdersInManyProcesses(t *testing.T) {
	t.Parallel()
	dbtest.Each(t, func(t *testing.T, database *dbtest.Database) {
		const orders, processes = 24, 3
		s := newShop(t, database)
		shops := []*shop{s}
		for range processes - 1 {
			shops = append(shops, s.again())
		}
		var group sync.WaitGroup
		for i := range orders {
			for _, process := range shops {
				group.Go(func() {
					checkout, err := process.engine.IssueLightning(context.Background(), openreceive.LightningRequest{Reference: fmt.Sprintf("order-%d", i), Amount: openreceive.Sats(int64(i + 1))})
					if err != nil {
						t.Error(describe(err))
						return
					}
					if err := s.wallet.Settle(checkout.PaymentHash); err != nil {
						t.Error(err)
					}
				})
			}
		}
		group.Wait()
		if made := len(s.wallet.Invoices()); made != orders {
			t.Errorf("%d orders have %d invoices", orders, made)
		}
		for range 3 {
			s.clock.Advance(13 * time.Second)
			for _, process := range shops {
				group.Go(func() {
					if _, err := process.engine.Reconcile(context.Background()); err != nil {
						t.Error(describe(err))
					}
				})
			}
			group.Wait()
		}
		delivered := map[string]int{}
		for _, process := range shops {
			for _, paid := range process.paidOrders() {
				delivered[paid.Reference]++
			}
		}
		for i := range orders {
			if reference := fmt.Sprintf("order-%d", i); delivered[reference] != 1 || s.deliveries(reference) != 1 {
				t.Errorf("%s was delivered %d times", reference, delivered[reference])
			}
		}
	})
}

// Attempts an older release closed too early are looked at once more.
func TestEarlyClosuresAreLookedAtOnceMore(t *testing.T) {
	t.Parallel()
	dbtest.Each(t, func(t *testing.T, database *dbtest.Database) {
		const now = 10_000_000
		ctx, l := context.Background(), newLedger(t, database, now)
		recent := int64(now - 86_400)
		closed := func(reference string, id, created int64, source, reason string) string {
			l.now = created
			hash := l.add(reference, id, created, created+600, source)
			if err := l.store().Close(ctx, hash, payments.Expired, reason, created+2000); err != nil {
				t.Fatal(err)
			}
			l.now = now
			return hash
		}
		late := closed("paid-late", 1, recent, "wallet", payments.ReasonNotFound)
		never := closed("never-paid", 2, recent+5, "wallet", payments.ReasonNotFound)
		untouched := []string{
			closed("host-timed", 3, recent+10, "host", payments.ReasonNotFound),
			closed("said-expired", 4, recent+15, "wallet", "wallet_reported_expired"),
			closed("too-old", 5, now-91*86_400, "wallet", payments.ReasonNotFound),
		}
		broken := closed("unreadable", 6, recent+20, "wallet", payments.ReasonNotFound)
		if _, err := l.db.Exec(database.Bind("UPDATE openreceive_payments SET checkout_data = '{' WHERE payment_hash = ?"), broken); err != nil {
			t.Fatal(err)
		}
		l.list = func(_ context.Context, request nwc.HistoryRequest) (any, error) {
			if paidAt := recent + 75; !request.Unpaid && request.From <= paidAt && (request.Until == 0 || paidAt <= request.Until) {
				return paged([]row{{"payment_hash": late, "created_at": recent, "settled_at": paidAt}}, request, 20), nil
			}
			return paged(nil, request, 20), nil
		}
		if _, err := l.scan(); err != nil {
			t.Fatal(err)
		}
		if l.wantStatus(late, payments.Settled, ""); len(l.paid) != 1 {
			t.Errorf("delivered %d times", len(l.paid))
		}
		l.wantStatus(never, payments.Expired, payments.ReasonNotFound)
		for i, hash := range untouched {
			if got := l.attempt(hash); got.Status != payments.Expired || (got.StatusReason == payments.ReasonNotFound) != (i != 1) {
				t.Errorf("attempt %d is %s %q", i+3, got.Status, got.StatusReason)
			}
		}
		calls := len(l.calls)
		l.now += 60
		if pass, err := l.scan(); err != nil || pass.Outcome != openreceive.PassIdle || len(l.calls) != calls {
			t.Errorf("the repair ran twice: %+v %v", pass, err)
		}
	})
}

// The quickstart's statement for an operator: a closed attempt is looked at
// again, and only the wallet can say that it was paid.
func TestAnOperatorReopensAClosedAttempt(t *testing.T) {
	t.Parallel()
	dbtest.Each(t, func(t *testing.T, database *dbtest.Database) {
		s := newShop(t, database)
		reopen := func(hash string) int64 {
			t.Helper()
			changed, err := s.db.Exec(database.Bind(`UPDATE openreceive_payments SET status = 'pending', status_reason = 'operator_requeued'
				WHERE payment_hash = ? AND status IN ('expired', 'attention')`), hash)
			if err != nil {
				t.Fatal(err)
			}
			rows, _ := changed.RowsAffected()
			return rows
		}
		late, never := s.sats("late", 5), s.sats("never", 6)
		if err := s.wallet.Expire(never.PaymentHash); err != nil {
			t.Fatal(err)
		}
		s.clock.Advance(30 * time.Minute)
		s.look()
		for checkout, want := range map[*openreceive.Checkout]openreceive.Status{&late: openreceive.Attention, &never: openreceive.Expired} {
			if got := s.lookup(checkout.Reference, checkout.PaymentHash); got.Status != want {
				t.Fatalf("%s is %s", checkout.Reference, got.Status)
			}
		}
		s.settle(late.PaymentHash)
		if s.look(); s.deliveries("late") != 0 {
			t.Fatal("a closed attempt was looked at")
		}
		if reopen(late.PaymentHash) != 1 || reopen(never.PaymentHash) != 1 {
			t.Fatal("nothing was reopened")
		}
		s.look()
		if got := s.lookup("late", late.PaymentHash); !got.Paid || s.deliveries("late") != 1 {
			t.Errorf("late: %s, delivered %d times", got.Status, s.deliveries("late"))
		}
		if got := s.lookup("never", never.PaymentHash); got.Paid || got.Status != openreceive.Expired {
			t.Errorf("never: %s", got.Status)
		}
		if reopen(late.PaymentHash) != 0 {
			t.Error("a paid attempt was reopened")
		}
	})
}

// A row nobody can read must not keep every other order from being paid.
func TestAnUnreadableAttemptStopsNothingElse(t *testing.T) {
	t.Parallel()
	dbtest.Each(t, func(t *testing.T, database *dbtest.Database) {
		s := newShop(t, database)
		bad := s.sats("bad", 5)
		good := s.sats("good", 6)
		if _, err := s.db.Exec(database.Bind("UPDATE openreceive_payments SET checkout_data = 'nwc secret=1' WHERE payment_hash = ?"), bad.PaymentHash); err != nil {
			t.Fatal(err)
		}
		s.settle(good.PaymentHash)
		if pass := s.look(); pass.Settled != 1 || s.deliveries("good") != 1 {
			t.Errorf("%+v", pass)
		}
		_, err := s.engine.Attempts(context.Background(), "bad")
		if known := wantErr(t, err, openreceive.ErrStorage); strings.Contains(known.Error()+known.Detail(), "secret=1") {
			t.Errorf("the row's content is in the error: %s (%s)", known, known.Detail())
		}
	})
}

// The scan state of a full batch is larger than MySQL's TEXT type.
func TestALargeScanStateComesBack(t *testing.T) {
	t.Parallel()
	dbtest.Each(t, func(t *testing.T, database *dbtest.Database) {
		ctx, l := context.Background(), newLedger(t, database, 1000)
		store := l.store()
		token, scheduler, ok, err := store.ClaimGate(ctx, 1000, 3, payments.LeaseSeconds)
		if err != nil || !ok {
			t.Fatal(ok, err)
		}
		for i := range payments.MaxWindows {
			var targets []payments.Target
			for j := range payments.BatchSize {
				targets = append(targets, payments.Target{PaymentHash: rawwallet.Hash(int64(i*1000 + j)), CreatedAt: 1000, ExpiresAt: 1600, CreatedAtSource: payments.FromWallet})
			}
			window := payments.NewWindow(targets, 1000)
			for _, target := range targets {
				window.Observations[target.PaymentHash] = payments.Observation{Status: payments.Pending, TransactionState: "accepted"}
			}
			scheduler.Windows = append(scheduler.Windows, window)
		}
		if held, err := store.Checkpoint(ctx, token, scheduler, 1001, true); err != nil || !held {
			t.Fatal(held, err)
		}
		_, back, ok, err := store.ClaimGate(ctx, 1020, 3, payments.LeaseSeconds)
		if err != nil || !ok || len(back.Windows) != payments.MaxWindows || len(back.Windows[1].Observations) != payments.BatchSize {
			t.Fatalf("%d windows came back: %t %v", len(back.Windows), ok, err)
		}
	})
}

// The row may be a payment this engine is looking for, so nothing is treated as
// absent while it cannot be read.
func TestAnUnreadableWalletRowClosesNothing(t *testing.T) {
	t.Parallel()
	for name, c := range map[string]struct {
		skipped any
		closes  bool
	}{
		"no readable hash":   {row{"type": "incoming", "payment_hash": "unusable"}, false},
		"this attempt":       {row{"type": "incoming", "payment_hash": rawwallet.Hash(1), "amount": "x"}, false},
		"some other payment": {row{"type": "incoming", "payment_hash": rawwallet.Hash(77), "amount": "x"}, true},
	} {
		t.Run(name, func(t *testing.T) {
			l := newLedger(t, dbtest.SQLite(t), 1000)
			hash := l.add("order", 1, 1000, 1600, "wallet")
			l.now = 1600 + payments.GraceSeconds
			l.list = func(_ context.Context, request nwc.HistoryRequest) (any, error) {
				if request.Offset > 0 {
					return []any{}, nil
				}
				return []any{c.skipped, row{"payment_hash": rawwallet.Hash(5), "settled_at": 7}}, nil
			}
			if _, err := l.scan(); err != nil {
				t.Fatal(err)
			}
			if c.closes {
				l.wantStatus(hash, payments.Expired, payments.ReasonNotFound)
			} else {
				l.wantStatus(hash, payments.Pending, "")
			}
		})
	}
}

// The wallet's owner can pay an invoice of another wallet, and even their own.
func TestAnOutgoingPaymentPaysNoOrder(t *testing.T) {
	t.Parallel()
	l := newLedger(t, dbtest.SQLite(t), 1000)
	hash := l.add("order", 1, 1000, 1600, "wallet")
	kind := "outgoing"
	l.list = func(_ context.Context, request nwc.HistoryRequest) (any, error) {
		if request.Offset > 0 {
			return []any{}, nil
		}
		return []any{row{"type": kind, "payment_hash": rawwallet.Hash(1), "settled_at": 1100, "created_at": 1000}}, nil
	}
	if _, err := l.scan(); err != nil {
		t.Fatal(err)
	}
	l.wantStatus(hash, payments.Pending, "")
	if len(l.paid) != 0 {
		t.Fatal("an outgoing payment delivered an order")
	}
	kind = "incoming"
	l.now += 60
	if _, err := l.scan(); err != nil {
		t.Fatal(err)
	}
	l.wantStatus(hash, payments.Settled, "")
}

// A payment read on a good page counts even when the next page fails.
func TestAPaymentSurvivesALaterBadPage(t *testing.T) {
	t.Parallel()
	l := newLedger(t, dbtest.SQLite(t), 1000)
	hash := l.add("order", 1, 1000, 1600, "wallet")
	l.add("other", 2, 1000, 1600, "wallet")
	l.list = func(_ context.Context, request nwc.HistoryRequest) (any, error) {
		if request.Offset == 0 {
			return []row{{"payment_hash": hash, "created_at": 1000, "settled_at": 1100}}, nil
		}
		return "nonsense", nil
	}
	if _, err := l.scan(); err == nil {
		t.Error("the bad page was not reported")
	}
	if l.wantStatus(hash, payments.Settled, ""); len(l.paid) != 1 {
		t.Errorf("delivered %d times", len(l.paid))
	}
}

// The caller can vanish at any moment. An invoice the wallet made is saved, and
// the next request gets that one.
func TestAnInvoiceIsKeptWhenTheCallerLeaves(t *testing.T) {
	t.Parallel()
	dbtest.Each(t, func(t *testing.T, database *dbtest.Database) {
		s := newShop(t, database)
		ctx, cancel := context.WithCancel(context.Background())
		s.wallet.Tamper(func(*openreceive.Invoice) { cancel() })
		_, _ = s.engine.IssueLightning(ctx, openreceive.LightningRequest{Reference: "order", Amount: openreceive.Sats(9)})
		s.wallet.Tamper(nil)
		again := s.sats("order", 9)
		if !again.Reused || again.PaymentHash != rawwallet.Hash(1) || len(s.wallet.Invoices()) != 1 {
			t.Errorf("the next request got %+v", again)
		}
	})
}

// The answer to COMMIT can get lost on the way. The row decides what happened.
func TestALostAnswerToCommit(t *testing.T) {
	t.Parallel()
	database := dbtest.SQLite(t)
	s := newShop(t, database)
	lossy := &lossyConnector{inner: s.db.Driver(), dsn: database.DSN}
	db := sql.OpenDB(lossy)
	defer db.Close()
	other := &shop{t: t, database: database, clock: s.clock, wallet: s.wallet, db: db}
	other.start()
	lossy.lose.Store(true)
	checkout, err := other.engine.IssueLightning(context.Background(), openreceive.LightningRequest{Reference: "order", Amount: openreceive.Sats(9)})
	if err != nil || checkout.PaymentHash != rawwallet.Hash(1) {
		t.Fatalf("%+v %v", checkout, err)
	}
	if lossy.lose.Load() {
		t.Fatal("no answer was lost")
	}
	s.settle(checkout.PaymentHash)
	s.clock.Advance(13 * time.Second)
	lossy.lose.Store(true)
	pass, err := other.engine.Reconcile(context.Background())
	if err != nil {
		t.Fatal(describe(err))
	}
	if lossy.lose.Load() {
		t.Fatal("no answer was lost")
	}
	if pass.Settled != 1 || len(pass.Failures) > 0 || len(other.after) != 1 {
		t.Errorf("%+v, and AfterPaid ran %d times", pass, len(other.after))
	}
	other.look()
	s.look()
	if s.deliveries("order") != 1 || !s.lookup("order", checkout.PaymentHash).Paid {
		t.Errorf("delivered %d times after %+v", s.deliveries("order"), pass)
	}
}
