package integration

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"sync"
	"testing"
	"time"

	openreceive "github.com/OpenReceive/openreceive/packages/go"
	"github.com/OpenReceive/openreceive/packages/go/integration/dbtest"
	"github.com/OpenReceive/openreceive/packages/go/testkit"
)

// The whole life of one order of 1,000 sats, with everything going wrong on the
// way that can: two requests at once, someone else's payment, a wallet that lies,
// a failed delivery, a process killed inside the transaction, and the same
// payment reported four times over. It ends with one paid attempt and one
// delivery.
func TestOneOrderIsPaidAndDeliveredOnce(t *testing.T) {
	t.Parallel()
	dbtest.Each(t, func(t *testing.T, database *dbtest.Database) {
		one := newShop(t, database)
		two := one.again()
		ctx := context.Background()

		// Two processes are asked at the same moment, five times each.
		checkouts := make([]openreceive.Checkout, 10)
		var group sync.WaitGroup
		for i := range checkouts {
			process := one
			if i%2 == 1 {
				process = two
			}
			group.Go(func() {
				var err error
				checkouts[i], err = process.engine.IssueLightning(ctx, openreceive.LightningRequest{Reference: "order-1", Amount: openreceive.Sats(1000)})
				if err != nil {
					t.Error(describe(err))
				}
			})
		}
		group.Wait()
		order := checkouts[0]
		for _, checkout := range checkouts {
			if checkout.PaymentHash != order.PaymentHash || checkout.Bolt11 != order.Bolt11 {
				t.Fatalf("one order got two invoices: %s and %s", order.PaymentHash, checkout.PaymentHash)
			}
		}
		if made := one.wallet.Calls("make_invoice"); made != 1 {
			t.Errorf("the wallet was asked for %d invoices", made)
		}
		if order.AmountMsats != 1_000_000 || !order.Original.Equal(openreceive.Sats(1000)) || order.Quote != nil {
			t.Errorf("the invoice is for %d msats and the order for %s", order.AmountMsats, order.Original)
		}

		// A payment of another app of the same wallet delivers nothing.
		stranger, err := one.wallet.MakeInvoice(ctx, openreceive.InvoiceRequest{AmountMsats: 1_000_000})
		if err != nil {
			t.Fatal(err)
		}
		one.settle(stranger.PaymentHash)
		if pass := one.look(); pass.Settled != 0 || one.deliveries("order-1") != 0 {
			t.Fatalf("someone else's payment delivered the order: %+v", pass)
		}
		if _, err := one.engine.Lookup(ctx, "order-1", stranger.PaymentHash); !errors.Is(err, openreceive.ErrAttemptNotFound) {
			t.Fatalf("a hash that is not the order's was found: %v", err)
		}
		if _, err := one.engine.Lookup(ctx, "order-2", order.PaymentHash); !errors.Is(err, openreceive.ErrAttemptNotFound) {
			t.Fatalf("the order's hash was found under another order: %v", err)
		}

		// The payer pays while nothing runs. The delivery fails after it wrote.
		one.settle(order.PaymentHash)
		if found := one.lookup("order-1", order.PaymentHash); found.Status != openreceive.Pending || found.Paid {
			t.Fatalf("a lookup alone changed the order: %+v", found)
		}
		one.setRefuse(errors.New("the warehouse is closed"))
		pass := one.look()
		if len(pass.Failures) != 1 || pass.Settled != 0 || !errors.Is(pass.Failures[0].Err, one.refuse) {
			t.Fatalf("the failed delivery was not reported: %+v", pass)
		}
		if one.deliveries("order-1") != 0 || one.lookup("order-1", order.PaymentHash).Status != openreceive.Pending {
			t.Fatal("a failed delivery left something behind")
		}

		// Another process is killed inside the same transaction.
		if database.Name == "sqlite" {
			one.clock.Advance(13 * time.Second)
			killInsideOnPaid(t, database, order.PaymentHash, one.clock.Now())
			if one.deliveries("order-1") != 0 || one.lookup("order-1", order.PaymentHash).Status != openreceive.Pending {
				t.Fatal("a killed process left something behind")
			}
		}

		// The warehouse opens. Both processes look, and the wallet repeats itself.
		one.setRefuse(nil)
		listening, stop := context.WithCancel(ctx)
		group.Go(func() { _ = two.engine.Run(listening) })
		eventually(t, func() bool { told, _ := one.wallet.Notify(order.PaymentHash); return told == 1 })
		one.clock.Advance(13 * time.Second)
		for range 4 {
			group.Go(func() { _, _ = one.engine.Reconcile(ctx) })
			group.Go(func() { _, _ = one.wallet.Notify(order.PaymentHash) })
		}
		eventually(t, func() bool { return one.lookup("order-1", order.PaymentHash).Status == openreceive.Settled })
		stop()
		group.Wait()

		three := one.again() // a restart
		three.look()
		found := three.lookup("order-1", order.PaymentHash)
		if !found.Paid || found.PaidBy.PaymentHash != order.PaymentHash || found.PaidAt.IsZero() {
			t.Fatalf("the order is not paid after a restart: %+v", found)
		}
		if count := one.deliveries("order-1"); count != 1 {
			t.Fatalf("the order was delivered %d times", count)
		}
		delivered := append(one.paidOrders(), two.paidOrders()...)
		if len(delivered) != 1 || len(three.paidOrders()) != 0 {
			t.Fatalf("OnPaid succeeded %d times", len(delivered))
		}
		got := delivered[0]
		if got.Reference != "order-1" || got.PaymentHash != order.PaymentHash || !got.Original.Equal(openreceive.Sats(1000)) ||
			got.AmountMsats != 1_000_000 || got.Status != openreceive.Settled || got.PaidAtSource != "settled_at" || got.PaidAt.IsZero() {
			t.Fatalf("OnPaid was given %+v", got)
		}
		if after := len(one.after) + len(two.after); after != 1 {
			t.Errorf("AfterPaid ran %d times", after)
		}

		// A paid order takes no new invoice.
		_, err = three.engine.IssueLightning(ctx, openreceive.LightningRequest{Reference: "order-1", Amount: openreceive.Sats(1000)})
		if refused := wantErr(t, err, openreceive.ErrAlreadyPaid); refused.Code != openreceive.CodeConflict || refused.Retryable {
			t.Errorf("got %#v", refused)
		}
	})
}

func eventually(t *testing.T, condition func() bool) {
	t.Helper()
	for deadline := time.Now().Add(20 * time.Second); time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
		if condition() {
			return
		}
	}
	t.Fatal("it did not happen within 20 seconds")
}

const crashEnv = "OPENRECEIVE_TEST_CRASH"

// killInsideOnPaid runs this test binary again as a shop that finds the payment
// and dies, without any cleanup, after OnPaid has written the delivery.
func killInsideOnPaid(t *testing.T, database *dbtest.Database, hash string, now time.Time) {
	t.Helper()
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	child := exec.Command(binary, "-test.run=^TestCrashingShop$", "-test.v")
	child.Env = append(os.Environ(), crashEnv+"="+database.DSN, crashEnv+"_HASH="+hash, crashEnv+"_NOW="+now.Format(time.RFC3339))
	output, err := child.CombinedOutput()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != 77 {
		t.Fatalf("the child did not reach OnPaid: %v\n%s", err, output)
	}
}

func TestCrashingShop(t *testing.T) {
	dsn := os.Getenv(crashEnv)
	if dsn == "" {
		t.Skip("only runs as a child of another test")
	}
	database := &dbtest.Database{Name: "sqlite", Dialect: openreceive.SQLite, Driver: "sqlite", DSN: dsn}
	now, err := time.Parse(time.RFC3339, os.Getenv(crashEnv+"_NOW"))
	if err != nil {
		t.Fatal(err)
	}
	crashing := &shop{t: t, database: database, clock: testkit.NewClock(now), db: database.Open(t)}
	crashing.wallet = testkit.NewWallet(crashing.clock.Now)
	// The child's wallet is its own, so give it the paid invoice.
	invoice, err := crashing.wallet.MakeInvoice(context.Background(), openreceive.InvoiceRequest{AmountMsats: 1_000_000})
	if err != nil || invoice.PaymentHash != os.Getenv(crashEnv+"_HASH") {
		t.Fatalf("the child's wallet made %s: %v", invoice.PaymentHash, err)
	}
	if err := crashing.wallet.SettleAt(invoice.PaymentHash, now); err != nil {
		t.Fatal(err)
	}
	crashing.start(func(options *openreceive.Options) {
		options.OnPaid = func(ctx context.Context, tx openreceive.Tx, paid openreceive.Attempt) error {
			if err := crashing.deliver(ctx, tx, paid); err != nil {
				return err
			}
			os.Exit(77)
			return nil
		}
	})
	pass, err := crashing.engine.Reconcile(context.Background())
	t.Fatalf("OnPaid did not run: %+v %v", pass, err)
}
