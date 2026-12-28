# OpenReceive for Go

Take Bitcoin payments over Lightning in a Go application, straight into your
own wallet. Use it behind a web shop, an API, a bot or a program with no web
pages. The payment records live in the database your application already has,
and your own code marks the order paid in the same transaction.

A payer can also send **USDT, USDC, SOL or ETH** when you configure a swap
provider. The provider converts the payment to **BTC over Lightning** in your
wallet. Swaps are optional, and the provider decides which assets and networks
are available.

## Install

```sh
go get github.com/OpenReceive/openreceive/packages/go
```

It needs Go 1.26 or newer and a `database/sql` driver of your choice for
SQLite, PostgreSQL, MySQL 8 or MariaDB.

**Start with the [Go quickstart](https://openreceive.org/guides/quickstart-go).**
It goes from the two tables to a paid order.

## In short

```go
import openreceive "github.com/OpenReceive/openreceive/packages/go"

engine, err := openreceive.New(ctx, db, openreceive.Options{
	WalletURI: os.Getenv("NWC_URI"), // a receive-only code from your wallet
	OnPaid: func(ctx context.Context, tx openreceive.Tx, paid openreceive.Attempt) error {
		_, err := tx.ExecContext(ctx,
			"UPDATE orders SET state = 'paid' WHERE id = $1 AND state = 'awaiting_payment'", paid.Reference)
		return err
	},
})

checkout, err := engine.IssueLightning(ctx, openreceive.LightningRequest{
	Reference: "order-1001", Amount: openreceive.Fiat("USD", "12.50"), Description: "Two coffees",
})
// checkout.Bolt11 is the invoice: a QR code, or text to copy

err = engine.Run(ctx) // records payments until ctx ends
```

## What is in the module

| Package | What it does |
| --- | --- |
| `openreceive` (this folder) | The engine: invoices, payments, exchange rates, optional swaps and their refunds |
| [`openreceivehttp`](openreceivehttp) | The routes that OpenReceive's checkout component talks to, as an `http.Handler` for `net/http`, chi, Gin, Echo or Fiber |
| [`testkit`](testkit) | A wallet, a swap provider and a clock for your own tests, with no network |
| [`migrations`](migrations) | The SQL for the two tables |

[`examples`](examples/README.md) has two complete programs.

## What to expect

- **It cannot spend.** The engine refuses a wallet code that could.
- **An order is delivered once.** `OnPaid` runs inside the transaction that
  records the payment. An error rolls both back, and a later look tries again.
- **An invoice is saved before it is shown.** Asking again for the same order
  returns the same invoice, also from another process.
- **A restart loses nothing.** The next look at the wallet finds what was paid
  in the meantime.
- **It starts nothing by itself.** No goroutine, connection or migration, until
  you call for one. `Close` ends everything, and leaves your database open.
- **It brings no database driver.** Its own requirements are
  `github.com/coder/websocket`, `github.com/btcsuite/btcd/btcec/v2` and
  `golang.org/x/crypto`.

What it costs in memory, connections and binary size is measured in
[integration/README.md](integration/README.md#what-it-costs).

Keep the wallet code and the swap provider's code on the server. They never
belong in a browser, a mobile app, a log or a repository.

## More

- [Go quickstart](https://openreceive.org/guides/quickstart-go), with wallet
  changes, late payments and upgrades
- [Testing your integration](https://openreceive.org/guides/host-testing)
- [Payment storage](https://openreceive.org/guides/storage)
- [All guides](https://openreceive.org/guides)
- [Changelog](https://github.com/OpenReceive/openreceive/blob/master/CHANGELOG.md)
