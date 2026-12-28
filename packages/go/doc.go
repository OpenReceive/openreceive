// Package openreceive accepts Bitcoin payments over Lightning in a Go
// application, into the application's own wallet. It keeps its records in the
// database the application already has, and it holds no money.
//
// Create an [Engine] once and share it. [New] checks the database and the
// options and makes no network call:
//
//	engine, err := openreceive.New(ctx, db, openreceive.Options{
//		WalletURI: os.Getenv("NWC_URI"),
//		OnPaid: func(ctx context.Context, tx openreceive.Tx, paid openreceive.Attempt) error {
//			_, err := tx.ExecContext(ctx,
//				"UPDATE orders SET state = 'paid' WHERE id = ? AND state = 'open'", paid.Reference)
//			return err
//		},
//	})
//
// [Engine.IssueLightning] returns an invoice for one of the application's
// orders. [Engine.Reconcile] asks the wallet what was paid, and runs OnPaid
// inside the transaction that records the payment, at most once for each order.
// [Engine.Run] does that in the background, for a process that wants it.
//
// With a swap provider in [Options].SwapURIs, a payer can also send USDT, USDC,
// SOL or ETH. The provider converts it to BTC over Lightning in the same
// wallet, and decides which assets and networks are available. See
// [Engine.PaymentMethods] and [Engine.CreateSwap].
//
// The tables come from [Migration], which the application applies with its own
// migration tool. Any database/sql driver for SQLite, PostgreSQL, MySQL or
// MariaDB works; this module imports none.
//
// The openreceivehttp package serves the OpenReceive checkout routes on top of
// an Engine as a standard http.Handler. The testkit package holds a scripted
// wallet and swap provider, so an application can test its own payment code
// with no wallet and no network.
//
// The guide is at https://openreceive.org/guides/quickstart-go.
package openreceive
