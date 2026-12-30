# Go quickstart

Take Bitcoin payments over Lightning in any Go application: a web shop, an
API, a bot, or a program with no web pages at all. Payments go straight to
your own wallet, and the records stay in the database your application already
has.

A payer can also send **USDT, USDC, SOL or ETH** if you configure a swap
provider. The provider converts the payment to **BTC over Lightning** in your
wallet. Swaps are optional, and the provider decides which assets and networks
are available.

You need Go 1.26 or newer and a `database/sql` connection to SQLite,
PostgreSQL, MySQL 8 or MariaDB.

## Install

```sh
go get github.com/OpenReceive/openreceive/packages/go
```

The package is named `openreceive`, so import it under that name:

```go
import (
	openreceive "github.com/OpenReceive/openreceive/packages/go"
	"github.com/OpenReceive/openreceive/packages/go/openreceivehttp" // the checkout's routes
	"github.com/OpenReceive/openreceive/packages/go/testkit"         // for your tests
)
```

It brings no database driver. Use the one you have. OpenReceive's tests run on
these:

| Database | Tested driver |
| --- | --- |
| PostgreSQL 18 | `github.com/jackc/pgx/v5/stdlib` |
| MySQL 8.4, MariaDB 11.8 | `github.com/go-sql-driver/mysql` |
| SQLite | `modernc.org/sqlite` |

An ORM that sits on `database/sql` hands you the `*sql.DB`: GORM's `db.DB()`,
Bun's `db.DB`, sqlx's `db.DB`. A `pgxpool.Pool` becomes one with
`stdlib.OpenDBFromPool(pool)`.

## Create the two tables

OpenReceive keeps its payment attempts in two tables beside your own,
`openreceive_payments` and `openreceive_meta`. Your migration tool creates
them. Copy the file for your database into your migrations folder:

- [`migrations/postgres.sql`](../../packages/go/migrations/postgres.sql)
- [`migrations/mysql.sql`](../../packages/go/migrations/mysql.sql), also for MariaDB
- [`migrations/sqlite.sql`](../../packages/go/migrations/sqlite.sql)

The same statements come from code, for a program that applies its own:

```go
statements, err := openreceive.Migration(openreceive.Postgres, "", "")
if err != nil {
	return err
}
for _, statement := range statements {
	if _, err := db.ExecContext(ctx, statement); err != nil {
		return err
	}
}
```

Each statement can run again without harm. To undo the migration, drop the two
tables. That deletes the payment records, so do it only when no payment is
open and you no longer need them.

On SQLite, open the database in WAL mode with a busy timeout, and with every
transaction written to disk before it counts:

```go
db, err := sql.Open("sqlite", "file:shop.db?_pragma=journal_mode(WAL)&_pragma=synchronous(FULL)&_pragma=busy_timeout(5000)")
```

## Add wallet credentials

<!-- shared:begin credentials -->
```dotenv
NWC_URI=
LSC_URI_PRIMARY=
LSC_URI_BACKUP=
```

1. Get a receive-only NWC code from a compatible wallet
   ([get one here](https://openreceive.org/get_a_nwc_code_to_receive_payments)).
   Put it in `NWC_URI`.
2. Optional: set up a [swap provider](https://openreceive.org/set_up_swap_provider).
   Put its connection string in `LSC_URI_PRIMARY`, and a second one in
   `LSC_URI_BACKUP` if you have one.

Never put these values in browser code. Your app refuses to start if the NWC
code also advertises spend methods such as `pay_invoice`. Create a
receive-only code instead ([Security](security.md)).
<!-- shared:end credentials -->

They are two kinds of secret. The wallet code can make invoices and read
payments, and cannot spend. The swap code is an account at the provider: it
can place and follow swap orders, and holds none of your money.

The Go module reads no environment variables and no `.env` file. Your program
passes the codes in, from wherever it keeps its secrets.

## Create the engine

Make one `Engine` when the program starts and share it. It is safe for
concurrent use.

```go
func openPayments(ctx context.Context, db *sql.DB) (*openreceive.Engine, error) {
	options := openreceive.Options{
		WalletURI: os.Getenv("NWC_URI"),
		OnPaid:    deliver,
	}
	for _, name := range []string{"LSC_URI_PRIMARY", "LSC_URI_BACKUP"} {
		if uri := os.Getenv(name); uri != "" {
			options.SwapURIs = append(options.SwapURIs, uri)
		}
	}
	engine, err := openreceive.New(ctx, db, options)
	if err != nil {
		return nil, err // a missing table, or a code that cannot be read
	}
	// Ask the wallet now, so that a code that can spend stops the program here
	// and not at a customer's checkout.
	switch _, err := engine.Preflight(ctx); {
	case errors.Is(err, openreceive.ErrWalletUnavailable):
		log.Print("the wallet does not answer yet, checkouts will try again: ", err)
	case err != nil:
		return nil, errors.Join(err, engine.Close())
	}
	return engine, nil
}

// deliver runs inside the transaction that records the payment. PaidAt is a
// time.Time: write paid.PaidAt.Unix() if your column holds Unix seconds.
func deliver(ctx context.Context, tx openreceive.Tx, paid openreceive.Attempt) error {
	_, err := tx.ExecContext(ctx,
		"UPDATE orders SET state = 'paid', paid_at = $1 WHERE id = $2 AND state = 'awaiting_payment'",
		paid.PaidAt, paid.Reference)
	return err
}
```

`New` makes no network call. The database stays yours: the engine never
migrates it, changes its settings or closes it. Prices are in US dollars
unless you list others in `Options.PriceCurrencies`
([Currencies](currencies.md)).

### Fulfill exactly once

`OnPaid` runs once for each order, and what it writes through `tx` is saved
together with the payment or not at all. If it returns an error, both are
rolled back and a later look tries again.

- **Write only through `tx`, and only to the database.** The order's lock is
  held while it runs. With a pool of one connection, using your `*sql.DB` here
  would wait for itself.
- **Return the error of a failed statement.** Some failures end the whole
  transaction. The engine then refuses every later statement and tries the
  order again.
- **Send emails and webhooks afterwards.** Write an outbox row in `OnPaid` and
  let your own job send it. `Options.AfterPaid` runs after the commit too, but
  a process that stops at that moment never calls it.
- **Keep the `WHERE state = 'awaiting_payment'`.** If an admin or another
  payment processor can also mark the order paid, that condition decides who
  was first.

If a payer pays a second invoice of the same order, the payment is recorded
with `status_reason = 'duplicate_settlement'` and `OnPaid` does not run again.
The money is in your wallet, and the payer may want it back.

### The reference

Everything is about one `Reference`: a string you choose, up to 200
characters. Use your order's id. Create the order before the checkout, keep the
same id when the payer tries again, and never use it for a second order. Once
a reference is paid, it takes no new invoice (`ErrAlreadyPaid`).

## Show a checkout page

The `openreceivehttp` package serves the routes that OpenReceive's checkout
component talks to, as a standard `http.Handler`:

```go
payments, err := openreceivehttp.New(engine, openreceivehttp.Options{
	// Who may act on this order? The reference comes from the payer's browser
	// and proves nothing: check it against your own session.
	Authorize: func(r *http.Request, call openreceivehttp.Call) (bool, error) {
		user := sessionUser(r) // your own login
		if user == "" {
			return false, nil
		}
		var owner string
		err := db.QueryRowContext(r.Context(), "SELECT user_id FROM orders WHERE id = $1", call.Reference).Scan(&owner)
		if errors.Is(err, sql.ErrNoRows) {
			return false, nil
		}
		return err == nil && owner == user, err
	},
	// What does it cost? Your order row decides, never the request.
	AmountFor: func(ctx context.Context, reference string) (openreceivehttp.Order, error) {
		var total, title string
		err := db.QueryRowContext(ctx, "SELECT total::text, title FROM orders WHERE id = $1", reference).Scan(&total, &title)
		if errors.Is(err, sql.ErrNoRows) {
			return openreceivehttp.Order{}, openreceive.ErrUnknownReference
		}
		return openreceivehttp.Order{Amount: openreceive.Fiat("USD", total), Description: title}, err
	},
})
if err != nil {
	log.Fatal(err)
}
mux.Handle("/openreceive/", payments)
```

The amount is a decimal string, such as `"12.50"`, or whole satoshis with
`openreceive.Sats(20_000)`. Never build it from a `float64`. `Description` is
what the payer is buying: the checkout and the payer's wallet show it.

The handler reads the whole request path, so it fits every router that can
mount an `http.Handler`:

| Router | Mount |
| --- | --- |
| `net/http` | `mux.Handle("/openreceive/", payments)` |
| chi | `router.Mount("/openreceive", payments)` |
| Gin | `router.Any("/openreceive/*path", gin.WrapH(payments))` |
| Echo | `e.Any("/openreceive/*", echo.WrapHandler(payments))` |
| Fiber | `app.All("/openreceive/*", adaptor.HTTPHandler(payments))` |

Set `Options.Prefix` to mount it elsewhere, or to `"/"` when your router takes
the prefix off.

The routes need no CSRF token. They accept only JSON and refuse a request that
a browser marks as coming from another site. If your router checks a token on
every POST, send it with the element's `csrf-header` attribute
([Frontend checkout](frontend-checkout.md)). A request can wait for the wallet
for some seconds, so leave `http.Server.WriteTimeout` unset or give it at least
60 seconds.

### Put the checkout on the order's page

**With `html/template`:** every
[GitHub release](https://github.com/OpenReceive/openreceive/releases) has a
`standalone-checkout-<version>.tar.gz` with one script and one stylesheet.
Unpack it into a folder of your app. The files sit in one top folder inside the
tarball, and `--strip-components=1` leaves it out:

```sh
mkdir -p openreceive-checkout
curl -fsSL https://github.com/OpenReceive/openreceive/releases/download/v<version>/standalone-checkout-<version>.tar.gz \
  | tar -xz --strip-components=1 -C openreceive-checkout
```

Then serve that folder:

```go
mux.Handle("GET /openreceive-checkout/",
	http.StripPrefix("/openreceive-checkout/", http.FileServer(http.Dir("openreceive-checkout"))))
```

```html
<link rel="stylesheet" href="/openreceive-checkout/openreceive-checkout.css">
<script type="module" src="/openreceive-checkout/openreceive-checkout.js"></script>

<openreceive-checkout reference="{{.Order.ID}}" prefix="/openreceive" resumable></openreceive-checkout>
```

**With a JavaScript build:** use `@openreceive/react`, `/vue`, `/svelte`,
`/angular` or `/elements` from npm, with the same `reference` and `prefix`
([Frontend checkout](frontend-checkout.md)).

The checkout makes the invoice, shows the QR code and changes to a receipt when
the payment arrives. It fires `openreceive-settled` for your own page. Give the
order a page of its own, so that a payer can reload it or come back to it. When
the order is paid, that page should say so.

Everything the checkout draws is inside the script. If your
Content-Security-Policy limits `img-src`, allow `data:`.

**With swaps on**, a deposit that arrives late or with the wrong amount is
refunded on a later visit, perhaps hours later or from another browser. Keep
the swap's payment hash on your order, in a column that is empty until a swap
starts, and give it back to the checkout:

```html
<openreceive-checkout id="checkout" reference="{{.Order.ID}}" prefix="/openreceive"
  resumable resume-payment-hash="{{.Order.SwapPaymentHash}}"></openreceive-checkout>
<script type="module">
  const checkout = document.getElementById("checkout");
  let saved = checkout.getAttribute("resume-payment-hash");
  checkout.addEventListener("openreceive-state", ({ detail: { state } }) => {
    if (state.rail !== "swap" || !state.payment_hash || state.payment_hash === saved) return;
    saved = state.payment_hash;
    const body = new URLSearchParams({ payment_hash: saved });
    fetch(`/orders/${checkout.getAttribute("reference")}/swap`, { method: "POST", body });
  });
</script>
```

```go
mux.HandleFunc("POST /orders/{id}/swap", func(w http.ResponseWriter, r *http.Request) {
	id, hash := r.PathValue("id"), r.FormValue("payment_hash")
	// The payment has to be one of this order's.
	if _, err := engine.Lookup(r.Context(), id, hash); err != nil {
		http.Error(w, "unknown payment", openreceive.AsError(err).Status)
		return
	}
	// The WHERE clause checks who is asking.
	if _, err := db.ExecContext(r.Context(),
		"UPDATE orders SET swap_payment_hash = $1 WHERE id = $2 AND user_id = $3", hash, id, sessionUser(r)); err != nil {
		http.Error(w, "try again", http.StatusInternalServerError)
		return
	}
	w.WriteHeader(http.StatusNoContent)
})
```

A visitor without a login needs a cookie that outlives the browser, such as
one with a `MaxAge` of 30 days. → [Swap refunds](swap-refunds.md)

## Or take payments without the checkout page

A bot, a terminal, a game or an API can call the engine directly and needs none
of the routes above:

```go
checkout, err := engine.IssueLightning(ctx, openreceive.LightningRequest{
	Reference:   order.ID,
	Amount:      openreceive.Fiat("USD", "12.50"),
	Description: "Two coffees",
})
switch {
case errors.Is(err, openreceive.ErrAlreadyPaid):
	// deliver it, or show the receipt
case err != nil:
	known := openreceive.AsError(err)
	fmt.Println(known.Message, known.Retryable) // safe to show; whether to try again
default:
	// Show it as a QR code and as text to copy.
	fmt.Println(checkout.Bolt11, "until", checkout.ExpiresAt)
}
```

The invoice is in your database before you get it. Asking again returns the
same one until it is about to expire, so an order never has two open Lightning
invoices. An unpaid invoice made for another price is `ErrAmountChanged`.

To see whether an order is paid:

- `engine.Check(ctx, reference, paymentHash)` looks at the wallet if it is time
  to, and then reads your database. A page that waits calls this.
- `engine.Lookup(ctx, reference, paymentHash)` reads the database alone.
- `engine.Attempts(ctx, reference)` lists every attempt of the order.

None of them checks who is asking. Do that first, with your own session.

Swaps work the same way: `PaymentMethods` lists what a payer can send,
`CreateSwap` returns the deposit address and the exact amount, `SwapStatus`
follows it, and `RefundSwap` asks for a deposit back. Show `DepositAmount` as
the only amount to send. `ProviderState: "completed"` is not a payment: an
order is paid when its `Status` is `Settled`.

## Find payments when nobody is looking

A payer can pay and close the page. The handler and `engine.Check` find that
payment at the next visit from anyone, which on a quiet site can be hours
later. Run one of these so that the order does not wait:

**A worker**, for a process that keeps running. It listens to the wallet, so an
order is paid within about a second:

```go
worker := make(chan error, 1)
go func() { worker <- engine.Run(ctx) }()
// … serve until ctx ends …
err := <-worker
```

`Run` returns `nil` when `ctx` ends. Any number of processes can run it over
one database.

**A job every minute**, from cron or your own scheduler:

```go
pass, err := engine.Reconcile(ctx) // an error means: nothing was lost, run it again
```

Both are safe beside each other and beside the routes: a lock in the database
lets one look at the wallet happen at a time. When no payment is awaited,
nothing is sent to the wallet.

A restart loses nothing. After it, the next look finds what was paid in the
meantime. Call `engine.Close()` before you close the database: it stops `Run`
and waits for calls in progress.

## Limits per visitor

A public shop can cap new invoices for each address:

```go
options.MintLimit = openreceive.MintLimit{PerHour: 60}
```

The handler counts the address of the connection. Behind a proxy that is the
proxy, so read the header your own proxy sets:

```go
openreceivehttp.Options{
	ClientIP: func(r *http.Request) string { return r.Header.Get("X-Real-IP") },
	// …
}
```

Use only a header that your proxy overwrites, or a payer can choose their own
address. A limit per user or per order is yours to add in
`openreceivehttp.Options.RateLimit`, or in `LightningRequest.BeforeMint`.
→ [Rate limiting](rate-limiting.md)

## Errors and logs

Every method returns an `*openreceive.Error`. `Message` is safe for a payer.
`Detail()` is for your log: it can hold the wallet's or the database's own
words, with the codes taken out. Use `errors.Is` with the `Err…` values, or
just read `Retryable`.

The engine and the handler log to `Options.Logger`, or to `slog.Default()`.
They never log a wallet code, a swap code or an invoice.

## Things an operator should know

- **`attention`** is a payment that the wallet still calls in flight long after
  its invoice expired. A payer does not see that status. List them with
  `SELECT reference, payment_hash FROM openreceive_payments WHERE status = 'attention'`
  and look the payment hash up in the wallet.
- **A payment after the end.** An unpaid attempt is closed 15 minutes after its
  invoice expired, once the wallet's history shows no payment, and is not
  looked at again. If the wallet does show a later payment for it, or for an
  `attention` one, open it again. The next look records it and runs `OnPaid`,
  and only if the wallet says that it was paid:

  ```sql
  UPDATE openreceive_payments
  SET status = 'pending', status_reason = 'operator_requeued'
  WHERE payment_hash = '…' AND status IN ('expired', 'attention');
  ```

- **Changing the wallet.** OpenReceive watches the wallet whose code it has
  now. An invoice made before the change still pays the old one, and nobody
  sees that payment. So change wallets when no checkout is open. A new code for
  the same wallet changes nothing
  ([When you change wallets](deploying.md#when-you-change-wallets)).
- **One wallet and one engine for each pair of tables.** Do not let another
  language's OpenReceive engine write to the same tables. Use
  `Options.PaymentsTable` and `Options.MetaTable` for a second set.
- **Upgrades.** A release that changes the tables says so in the
  [changelog](../../CHANGELOG.md). An engine refuses to start on tables that a
  newer release wrote (`ErrSchemaTooNew`), so run a newer migration only when
  you will not go back to the older program.

## Test it

The `testkit` package has a wallet, a swap provider and a clock that need no
network. Your real `OnPaid` runs:

```go
clock := testkit.NewClock(time.Date(2030, 1, 1, 0, 0, 0, 0, time.UTC))
wallet := testkit.NewWallet(clock.Now)
engine, err := openreceive.New(ctx, db, openreceive.Options{
	Wallet: wallet, PriceSource: testkit.Prices{}, Clock: clock.Now, OnPaid: deliver,
})
// …
checkout, err := engine.IssueLightning(ctx, request)
err = wallet.Settle(checkout.PaymentHash) // the payer pays
_, err = engine.Reconcile(ctx)            // deliver runs
```

→ [Testing your integration](host-testing.md#inject-a-fake-wallet-client-go)

Then try the real thing. Start your app with your code, open an order's page,
and check that the payment icons and wallet logos show. To see an order become
paid, pay a small one from your own wallet.

Two complete programs are in
[`packages/go/examples`](../../packages/go/examples/README.md): a shop with the
checkout page, and one that uses the engine directly. Both run with a pretend
wallet when `NWC_URI` is not set.

<!-- shared:begin next -->
## Next

- [Authorization](authorization.md) — your policy boundary
- [Payment storage](storage.md) — the table the library owns, and its state machine
- [Frontend Checkout](frontend-checkout.md) — what the browser side is responsible for
- [Automated Swaps](automated-swaps.md) — `swap_data`, and what turning swaps on commits you to
- [Swap refunds](swap-refunds.md) — the refund flow, and the per-order URL a payer needs to come back and claim a refund. Read it before you set `LSC_URI_PRIMARY`
- [Security](security.md) — which secrets must stay on the server

More on wiring, storage, and routes:
[Authorization](authorization.md), [Payment storage](storage.md),
[API reference](api-reference.md).
<!-- shared:end next -->
