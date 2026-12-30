# Environment variables

OpenReceive reads only a few environment variables, and they are mostly
secrets: one wallet connection, an optional pair of swap providers, and a few
non-secret operational toggles. Currencies, route prefixes, callbacks, and other
ordinary app settings do **not** belong here. Put those in your framework's
normal tracked configuration, such as a Node configuration module or a Rails
initializer.

The libraries read the process environment: `process.env` in Node, `ENV` in
Ruby, `os.environ` in Python, `getenv()` and `$_ENV` in PHP. They do not find
or load a `.env` file themselves. Your app's entry point may load one for local
development. In production, supply the same variables through your secret
manager or process environment. Three engines differ, and
[Which engine reads which variable](#which-engine-reads-which-variable) says
how. A template with every variable and a placeholder for each code is
[`.env.example`](https://github.com/OpenReceive/openreceive/blob/master/.env.example)
in the OpenReceive repository.

## Required

| Variable | Meaning |
| --- | --- |
| `NWC_URI` | The **receive-only** Nostr Wallet Connect connection. OpenReceive builds its wallet client from it. Boot fails closed (refuses to start) when it is missing, cannot be parsed, or advertises spend methods. Never expose any part of it to browser code. |

```dotenv
NWC_URI=nostr+walletconnect://WALLET_SERVICE_PUBLIC_KEY?relay=wss%3A%2F%2Frelay.example&secret=CLIENT_SECRET
```

If you pass the connection in code instead (`createOpenReceive({ nwc })`, Rails
`config.nwc`), the variable is not read at all. The Go module never reads it:
your program passes the code in `Options.WalletURI`.

## Swap providers (optional)

| Variable | Meaning |
| --- | --- |
| `LSC_URI_PRIMARY` | Primary [Lightning Swap Connect](lightning-swap-connect.md) provider. If you omit it, checkout is Lightning-only. |
| `LSC_URI_BACKUP` | Backup provider. OpenReceive uses it **only** when the primary is down (a network or API failure). |

```dotenv
LSC_URI_PRIMARY=lightning+swapconnect://primary.example/?key=...&secret=...
LSC_URI_BACKUP=
```

While the primary answers, OpenReceive uses only the primary for catalogs,
quotes, and creates. If a healthy primary simply does not offer an asset,
OpenReceive does **not** fall back to the backup for that asset. An empty
connection value is ignored.

## Optional toggles (non-secret)

| Variable | Default | Meaning |
| --- | --- | --- |
| `LOG_LEVEL` | `INFO` | Node only. Console and file verbosity: `DEBUG` \| `INFO` \| `WARN` \| `ERROR`. Case-insensitive. |
| `OPENRECEIVE_ALLOW_SPEND_CAPABLE_NWC` | unset (off) | Boot even when the wallet advertises spend methods such as `pay_invoice`. Accepts `1` / `true` / `yes`. Any other value logs a warning and counts as off. **A leaked spend-capable code can drain the wallet.** Set this only when the wallet cannot create a receive-only code and you accept that risk. Same as `allowSpendCapableWallet` / `config.allow_spend_capable_wallet`. |
| `OPENRECEIVE_PRICE_FEED_PRIMARY_URL` | built-in feed | Replaces the BTC/fiat price feed. It must serve Simple Price JSON. For development and testing. |
| `OPENRECEIVE_PRICE_FEED_FALLBACK_URL` | built-in feed | Fallback price feed, in the same format. |
| `OPENRECEIVE_NOTIFICATIONS_RECONCILE_INTERVAL_SECONDS` | `15` | Seconds between the periodic reconcile passes of the notifications worker in Rails, Python, PHP and .NET. A positive whole number: the Rails and Django workers refuse to start otherwise. The Node worker takes `pollIntervalMs` in code instead. |
| `OPENRECEIVE_PREFLIGHT` | unset (off) | Django only. `OPENRECEIVE_PREFLIGHT=1 manage.py check --deploy` runs the wallet preflight as a system check at deploy time. Accepts `1` / `true` / `yes`. |

## Which engine reads which variable

| Variable | Node | Rails | Python | PHP | .NET | Go |
| --- | --- | --- | --- | --- | --- | --- |
| `NWC_URI` | yes | yes | yes | yes | yes | no |
| `LSC_URI_PRIMARY`, `LSC_URI_BACKUP` | yes | yes | yes | yes | yes | no |
| `OPENRECEIVE_ALLOW_SPEND_CAPABLE_NWC` | yes | yes | yes | yes | yes | no |
| `OPENRECEIVE_PRICE_FEED_PRIMARY_URL`, `OPENRECEIVE_PRICE_FEED_FALLBACK_URL` | yes | yes | yes | yes | yes | no |
| `OPENRECEIVE_NOTIFICATIONS_RECONCILE_INTERVAL_SECONDS` | no | yes | yes | yes | yes | no |
| `LOG_LEVEL` | yes | no | no | no | no | no |
| `OPENRECEIVE_PREFLIGHT` | no | no | Django | no | no | no |

- **Python** covers FastAPI, Flask and Django. **PHP** covers plain PHP,
  Laravel and Symfony.
- **Laravel** reads `NWC_URI`, `LSC_URI_PRIMARY`, `LSC_URI_BACKUP` and
  `OPENRECEIVE_ALLOW_SPEND_CAPABLE_NWC` through `env()` in
  `config/openreceive.php`, so they work under `php artisan config:cache`.
  If you published that file before 0.6.20, remove the `(bool)` in front of
  `env('OPENRECEIVE_ALLOW_SPEND_CAPABLE_NWC', false)`: with it, `no`, `off` or
  a typo reads as on.
- **ASP.NET Core** reads each name from `IConfiguration` first, flat
  (`NWC_URI`) or under an `OpenReceive` section (`OpenReceive:NWC_URI`), and
  then from the process environment. So user-secrets and `appsettings` sources
  work too. Keep the codes out of tracked files.
- **Go** reads no environment variables. Your program reads them and passes
  the values in `openreceive.Options`: `WalletURI`, `SwapURIs` and
  `AllowSpendCapableWallet`. The [Go quickstart](quickstart-go.md) shows it.
- Most shop plugins (WooCommerce, Magento, nopCommerce and others) keep the
  codes in the shop's own settings, not in the environment. Each plugin's
  quickstart says where.

## Not an environment variable

`OPENRECEIVE_ATTEMPT_EXPIRY_GRACE_SECONDS` looks like an environment variable,
but it is not. It is an **exported constant** (900 seconds) in
`@openreceive/http`. It is part of the rule for closing attempts, not
deployment configuration. Setting it in the environment does nothing. See
[Storage](storage.md#attempt-state-machine).

For the URI format and security of swap connections, see
[Lightning Swap Connect](lightning-swap-connect.md).
