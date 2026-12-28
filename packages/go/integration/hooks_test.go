package integration

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	openreceive "github.com/OpenReceive/openreceive/packages/go"
	"github.com/OpenReceive/openreceive/packages/go/integration/dbtest"
)

// The guide tells a hook to compare the price it is handed with the order's
// own. A price in a bitcoin unit is kept in satoshis, and is still the same.
func TestAPriceInABitcoinUnitIsTheOrdersPrice(t *testing.T) {
	t.Parallel()
	for _, price := range []openreceive.Amount{openreceive.Fiat("BTC", "0.0005"), openreceive.Fiat("SAT", "1000"), openreceive.Fiat("sats", "1000"), openreceive.Sats(1000), openreceive.Fiat("USD", "5")} {
		s := newShop(t, dbtest.SQLite(t))
		s.setOnPaid(func(_ context.Context, _ openreceive.Tx, paid openreceive.Attempt) error {
			if !paid.Original.Equal(price) || !price.Equal(paid.Original) || paid.Original.Equal(openreceive.Sats(999)) {
				return fmt.Errorf("paid %s", paid.Original)
			}
			return nil
		})
		order, err := s.issue(openreceive.LightningRequest{Reference: "order", Amount: price})
		if err != nil {
			t.Fatal(describe(err))
		}
		s.settle(order.PaymentHash)
		if pass := s.look(); pass.Settled != 1 || len(pass.Failures) > 0 {
			t.Errorf("%s: %+v", price, pass)
		}
	}
}

// An application can forget to close the rows it read. The pass, the pool and
// Close must not wait for them.
func TestAHookLeavesRowsOpen(t *testing.T) {
	t.Parallel()
	const several = "SELECT reference FROM openreceive_payments UNION ALL SELECT 'x'"
	read := map[string]func(context.Context, openreceive.Tx) error{
		"rows": func(ctx context.Context, tx openreceive.Tx) error {
			rows, err := tx.QueryContext(ctx, several)
			if err == nil && !rows.Next() {
				err = errors.New("no row")
			}
			return err
		},
		"a row that was never scanned": func(ctx context.Context, tx openreceive.Tx) error {
			return tx.QueryRowContext(ctx, several).Err()
		},
	}
	dbtest.Each(t, func(t *testing.T, database *dbtest.Database) {
		s := newShop(t, database)
		s.db.SetMaxOpenConns(1)
		began := time.Now()
		for name, leave := range read {
			for _, ending := range []error{errors.New("the application refuses"), nil} {
				label := fmt.Sprintf("%s, %v", name, ending)
				hook := func(_ context.Context, tx openreceive.Tx, _ openreceive.Attempt) error {
					// Not the hook's own context: nothing would ever end this one.
					if err := leave(context.Background(), tx); err != nil {
						t.Error(label, err)
					}
					return ending
				}
				s.setOnPaid(hook)
				s.setOnIssued(nil)
				order := s.sats(label, 5)
				s.settle(order.PaymentHash)
				s.look()
				if found := s.lookup(label, order.PaymentHash); found.Paid != (ending == nil) {
					t.Errorf("%s: paid is %v", label, found.Paid)
				}
				s.setOnIssued(hook)
				if _, err := s.issue(openreceive.LightningRequest{Reference: label + " next", Amount: openreceive.Sats(5)}); (err == nil) != (ending == nil) {
					t.Errorf("%s: issuing said %v", label, err)
				}
			}
		}
		if err := s.engine.Close(); err != nil {
			t.Error(err)
		}
		if took := time.Since(began); took > 10*time.Second {
			t.Errorf("took %s", took)
		}
	})
}

// credit is the write that must happen once for each payment.
func credit(ctx context.Context, tx openreceive.Tx) error {
	_, err := tx.ExecContext(ctx, "UPDATE stock SET credits = credits + 1 WHERE id = 1")
	return err
}

func (s *shop) stock(statements ...string) {
	s.t.Helper()
	for _, statement := range append([]string{"CREATE TABLE stock (id INTEGER PRIMARY KEY, credits INTEGER NOT NULL)", "INSERT INTO stock VALUES (1, 0), (2, 0), (3, 0)"}, statements...) {
		if _, err := s.db.Exec(statement); err != nil {
			s.t.Fatal(err)
		}
	}
}

func (s *shop) credits() (count int) {
	s.t.Helper()
	if err := s.db.QueryRow("SELECT credits FROM stock WHERE id = 1").Scan(&count); err != nil {
		s.t.Fatal(err)
	}
	return count
}

// SQLite rolls the whole transaction back when it interrupts a write. A hook
// that does not mind losing that write must not go on outside a transaction.
func TestAHookIgnoresAnInterruptedWrite(t *testing.T) {
	t.Parallel()
	const slow = "INSERT INTO audit SELECT x FROM (WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x < 30000000) SELECT x FROM n)"
	optional := map[string]func(context.Context, openreceive.Tx) error{
		"exec": func(ctx context.Context, tx openreceive.Tx) error { _, err := tx.ExecContext(ctx, slow); return err },
		"query": func(ctx context.Context, tx openreceive.Tx) error {
			var x int
			return tx.QueryRowContext(ctx, slow+" RETURNING x").Scan(&x)
		},
	}
	for name, write := range optional {
		s := newShop(t, dbtest.SQLite(t))
		s.stock("CREATE TABLE audit (x INTEGER)")
		runs := 0
		s.setOnPaid(func(ctx context.Context, tx openreceive.Tx, _ openreceive.Attempt) error {
			if runs++; runs <= 3 {
				short, cancel := context.WithTimeout(ctx, 20*time.Millisecond)
				defer cancel()
				if write(short, tx) == nil {
					t.Error("the write was not interrupted")
				}
				if err := credit(ctx, tx); err == nil {
					t.Errorf("%s: a statement ran after the transaction had ended", name)
				}
				var credits int
				if err := tx.QueryRowContext(ctx, "SELECT credits FROM stock WHERE id = 1").Scan(&credits); err == nil {
					t.Errorf("%s: a query ran after the transaction had ended", name)
				}
				return nil // and says that all is well
			}
			return credit(ctx, tx)
		})
		order := s.sats("order", 5)
		s.settle(order.PaymentHash)
		for range 3 {
			if pass := s.look(); pass.Settled != 0 || len(pass.Failures) != 1 || s.lookup("order", order.PaymentHash).Paid {
				t.Errorf("%s: %+v", name, pass)
			}
		}
		if pass := s.look(); pass.Settled != 1 || s.credits() != 1 || !s.lookup("order", order.PaymentHash).Paid {
			t.Errorf("%s: %+v, %d credits", name, pass, s.credits())
		}
	}
}

// MySQL does the same to the one of two deadlocked transactions that wrote less.
// The engine runs such a transaction again.
func TestAHookIgnoresADeadlock(t *testing.T) {
	t.Parallel()
	dbtest.Each(t, func(t *testing.T, database *dbtest.Database) {
		if database.Dialect != openreceive.MySQL {
			t.Skip("PostgreSQL refuses to go on after a failure, and SQLite has one writer")
		}
		s := newShop(t, database)
		s.stock("CREATE TABLE ballast (id INTEGER PRIMARY KEY)")
		var runs atomic.Int32
		blocked := make(chan error, 1)
		s.setOnPaid(func(ctx context.Context, tx openreceive.Tx, _ openreceive.Attempt) error {
			if _, err := tx.ExecContext(ctx, "UPDATE stock SET credits = credits WHERE id = 2 AND credits = 0 FOR UPDATE"); err == nil {
				return errors.New("this statement is not SQL")
			} // a harmless failure: the transaction is still there
			var held int
			if err := tx.QueryRowContext(ctx, "SELECT credits FROM stock WHERE id = 2 FOR UPDATE").Scan(&held); err != nil {
				return err
			}
			if runs.Add(1) == 1 {
				other, err := s.db.Begin()
				if err != nil {
					return err
				}
				values := strings.TrimSuffix(strings.Repeat("(?),", 500), ",")
				numbers := make([]any, 500)
				for i := range numbers {
					numbers[i] = i
				}
				if _, err := other.Exec("INSERT INTO ballast VALUES "+values, numbers...); err != nil {
					return err
				}
				if _, err := other.Exec("UPDATE stock SET credits = 7 WHERE id = 3"); err != nil {
					return err
				}
				go func() {
					_, err := other.Exec("UPDATE stock SET credits = 7 WHERE id = 2")
					blocked <- errors.Join(err, other.Commit())
				}()
				time.Sleep(300 * time.Millisecond) // until it waits
				if _, err := tx.ExecContext(ctx, "UPDATE stock SET credits = 8 WHERE id = 3"); err == nil {
					t.Error("no deadlock")
				}
			}
			_ = credit(ctx, tx)
			return nil
		})
		order := s.sats("order", 5)
		s.settle(order.PaymentHash)
		pass := s.look()
		if err := <-blocked; err != nil {
			t.Error(err)
		}
		if pass.Settled != 1 || s.credits() != 1 || runs.Load() != 2 || !s.lookup("order", order.PaymentHash).Paid || len(s.after) != 1 {
			t.Errorf("%+v, %d credits after %d runs, AfterPaid %d times", pass, s.credits(), runs.Load(), len(s.after))
		}
	})
}

// A failed statement that ended nothing leaves the hook free to go on.
func TestAHookIgnoresAHarmlessFailure(t *testing.T) {
	t.Parallel()
	dbtest.Each(t, func(t *testing.T, database *dbtest.Database) {
		s := newShop(t, database)
		s.stock()
		var kept openreceive.Tx
		s.setOnPaid(func(ctx context.Context, tx openreceive.Tx, _ openreceive.Attempt) error {
			kept = tx
			if _, err := tx.PrepareContext(ctx, "SELECT 1"); err == nil {
				t.Error("a statement was prepared")
			}
			if database.Dialect != openreceive.Postgres {
				if _, err := tx.ExecContext(ctx, "INSERT INTO stock VALUES (1, 5)"); err == nil {
					t.Error("a duplicate key was accepted")
				}
			}
			rows, err := tx.QueryContext(ctx, "SELECT id FROM stock ORDER BY id")
			if err != nil {
				return err
			}
			count := 0
			for rows.Next() {
				count++
			}
			if rows.Err() != nil || count != 3 {
				t.Errorf("read %d rows, %v", count, rows.Err())
			}
			return credit(ctx, tx)
		})
		order := s.sats("order", 5)
		s.settle(order.PaymentHash)
		if pass := s.look(); pass.Settled != 1 || s.credits() != 1 {
			t.Fatalf("%+v, %d credits", pass, s.credits())
		}
		// The hook is over, and so is its transaction.
		if err := credit(context.Background(), kept); err == nil || s.credits() != 1 {
			t.Errorf("%v, %d credits", err, s.credits())
		}
	})
}

// A wallet that answers with an invoice it gave before breaks the contract,
// also when the order it belongs to is the same.
func TestTheWalletRepeatsAnInvoiceOfTheSameOrder(t *testing.T) {
	t.Parallel()
	dbtest.Each(t, func(t *testing.T, database *dbtest.Database) {
		s, _ := swapShop(t, database)
		repeat := func(earlier openreceive.Attempt) {
			s.wallet.Tamper(func(i *openreceive.Invoice) { i.PaymentHash, i.Bolt11 = earlier.PaymentHash, earlier.Bolt11 })
		}
		lightning := s.sats("a", 20_000)
		repeat(lightning.Attempt)
		if made, err := s.engine.CreateSwap(t.Context(), tron("a")); err == nil || !strings.Contains(err.Error(), "receive-checkout contract") {
			t.Errorf("%+v %s", made, describe(err))
		}
		s.wallet.Tamper(nil)
		swapped, err := s.engine.CreateSwap(t.Context(), tron("b"))
		if err != nil {
			t.Fatal(describe(err))
		}
		repeat(swapped.Attempt)
		if made, err := s.issue(openreceive.LightningRequest{Reference: "b", Amount: openreceive.Sats(20_000)}); err == nil {
			t.Errorf("%+v", made)
		}
	})
}

// One damaged row must not keep the order's own payment from being recorded, nor
// other orders' unpaid invoices open.
func TestADamagedAttemptStopsNothingElse(t *testing.T) {
	t.Parallel()
	dbtest.Each(t, func(t *testing.T, database *dbtest.Database) {
		s, _ := swapShop(t, database)
		damaged, err := s.engine.CreateSwap(t.Context(), tron("order"))
		if err != nil {
			t.Fatal(describe(err))
		}
		paid := s.sats("order", 20_000)
		other := s.sats("other", 5)
		if _, err := s.db.Exec(database.Bind("UPDATE openreceive_payments SET swap_data = 'x' WHERE payment_hash = ?"), damaged.PaymentHash); err != nil {
			t.Fatal(err)
		}
		s.settle(paid.PaymentHash)
		if pass := s.look(); pass.Settled != 1 || len(pass.Failures) > 0 || s.deliveries("order") != 1 {
			t.Errorf("%+v, delivered %d times", pass, s.deliveries("order"))
		}
		s.clock.Advance(3 * time.Hour)
		for range 4 {
			s.look()
		}
		for _, hash := range []string{damaged.PaymentHash, other.PaymentHash} {
			var status string
			if err := s.db.QueryRow(database.Bind("SELECT status FROM openreceive_payments WHERE payment_hash = ?"), hash).Scan(&status); err != nil || status == "pending" {
				t.Errorf("%s is %s, %v", hash, status, err)
			}
		}
	})
}

type crashingWallet struct {
	openreceive.Wallet
	left atomic.Int32
}

func (w *crashingWallet) Info(ctx context.Context) (openreceive.WalletInfo, error) {
	if w.left.Add(-1) >= 0 {
		panic("a bug in the application's own wallet")
	}
	return w.Wallet.Info(ctx)
}

// net/http recovers a panic and goes on serving. The next checkout must be able
// to ask the wallet again.
func TestAWalletCheckThatPanics(t *testing.T) {
	t.Parallel()
	s := newShop(t, dbtest.SQLite(t), func(o *openreceive.Options) {
		wallet := &crashingWallet{Wallet: o.Wallet}
		wallet.left.Store(1)
		o.Wallet = wallet
	})
	func() {
		defer func() {
			if recover() == nil {
				t.Error("the panic was hidden")
			}
		}()
		_, _ = s.issue(openreceive.LightningRequest{Reference: "a", Amount: openreceive.Sats(5)})
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, err := s.engine.IssueLightning(ctx, openreceive.LightningRequest{Reference: "b", Amount: openreceive.Sats(5)}); err != nil {
		t.Error(describe(err))
	}
}

type failingPrices struct{ err error }

func (p failingPrices) BTCPrice(context.Context, string) (string, error) { return "", p.err }

// An outage of the application's own price source passes, whatever the currency.
func TestTheApplicationsPricesFail(t *testing.T) {
	t.Parallel()
	for _, test := range []struct {
		err    error
		status int
		retry  bool
	}{{errors.New("503 from the price service"), 503, true}, {fmt.Errorf("no such currency: %w", openreceive.ErrCurrencyUnsupported), 400, false}} {
		s := newShop(t, dbtest.SQLite(t), func(o *openreceive.Options) {
			o.PriceSource, o.PriceCurrencies = failingPrices{test.err}, []string{"USD", "XOF"}
		})
		for _, currency := range []string{"USD", "XOF"} {
			_, err := s.issue(openreceive.LightningRequest{Reference: "a", Amount: openreceive.Fiat(currency, "5000")})
			if known := openreceive.AsError(err); err == nil || known.Status != test.status || known.Retryable != test.retry {
				t.Errorf("%s: %s", currency, describe(err))
			}
		}
	}
}
