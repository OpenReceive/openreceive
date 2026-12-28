package openreceive_test

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log"
	"os"
	"time"

	openreceive "github.com/OpenReceive/openreceive/packages/go"
)

var (
	ctx    = context.Background()
	db     *sql.DB
	engine *openreceive.Engine
)

// The database is the application's own, with the tables of Migration in it.
func ExampleNew() {
	engine, err := openreceive.New(ctx, db, openreceive.Options{
		WalletURI: os.Getenv("NWC_URI"), // receive-only
		OnPaid: func(ctx context.Context, tx openreceive.Tx, paid openreceive.Attempt) error {
			// Inside the transaction that records the payment.
			_, err := tx.ExecContext(ctx, "UPDATE orders SET state = 'paid' WHERE id = $1 AND state = 'open'", paid.Reference)
			return err
		},
	})
	if err != nil {
		log.Fatal(err)
	}
	defer engine.Close()

	// Optional: find out at once whether the wallet works.
	if _, err := engine.Preflight(ctx); errors.Is(err, openreceive.ErrWalletCanSpend) {
		log.Fatal("use a receive-only code: ", err)
	}
}

func ExampleEngine_IssueLightning() {
	checkout, err := engine.IssueLightning(ctx, openreceive.LightningRequest{
		Reference:   "order-1001",
		Amount:      openreceive.Fiat("USD", "12.50"), // or openreceive.Sats(20_000)
		Description: "Two coffees",
	})
	switch {
	case errors.Is(err, openreceive.ErrAlreadyPaid):
		fmt.Println("this order is paid")
	case err != nil:
		fmt.Println("try again later:", openreceive.AsError(err).Retryable)
	default:
		fmt.Println(checkout.Bolt11, "until", checkout.ExpiresAt)
	}
}

// A worker finds payments also while nobody looks at a page.
func ExampleEngine_Run() {
	ctx, stop := context.WithCancel(ctx)
	worker := make(chan error, 1)
	go func() { worker <- engine.Run(ctx) }()

	// … serve until the process is asked to end …

	stop()
	if err := <-worker; err != nil {
		log.Print(err)
	}
}

// A job on a timer does the work of Run for an application without a process
// that keeps running.
func ExampleEngine_Reconcile() {
	pass, err := engine.Reconcile(ctx)
	if err != nil {
		log.Print("nothing was lost, the next run tries again: ", err)
	}
	fmt.Println(pass.Settled, "payments recorded")
}

// Check the session before Check: a reference alone says nothing about who is
// asking.
func ExampleEngine_Check() {
	found, err := engine.Check(ctx, "order-1001", "the attempt's payment hash")
	if errors.Is(err, openreceive.ErrAttemptNotFound) {
		fmt.Println("no such payment")
		return
	}
	fmt.Println(found.Paid, err)
}

// With a swap provider in Options.SwapURIs, a payer can send another asset. The
// merchant's wallet still receives Lightning.
func ExampleEngine_CreateSwap() {
	price := openreceive.Fiat("USD", "12.50")
	methods, err := engine.PaymentMethods(ctx, price)
	if err != nil {
		log.Print(err)
		return
	}
	for _, method := range methods {
		fmt.Println(method.Label, "on", method.Network, method.Available, method.Message)
	}
	swap, err := engine.CreateSwap(ctx, openreceive.SwapRequest{
		LightningRequest: openreceive.LightningRequest{Reference: "order-1001", Amount: price},
		Asset:            "USDT_TRON",
	})
	if err != nil {
		log.Print(err)
		return
	}
	fmt.Println("send exactly", swap.DepositAmount, "to", swap.DepositAddress, "before", swap.DepositExpiresAt.Format(time.Kitchen))
}

func ExampleAmount_Equal() {
	order := openreceive.Fiat("USD", "5")
	fmt.Println(order.Equal(openreceive.Fiat("USD", "5.00")))
	fmt.Println(order.Equal(openreceive.Fiat("EUR", "5.00")))
	fmt.Println(openreceive.Fiat("USD", "0.1").Validate(), openreceive.Fiat("USD", "ten").Validate() != nil)
	// Output:
	// true
	// false
	// <nil> true
}

func ExampleMigration() {
	statements, err := openreceive.Migration(openreceive.Postgres, "", "")
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println(len(statements), "statements for your migration tool")
	// Output: 6 statements for your migration tool
}
