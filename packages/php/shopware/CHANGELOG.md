# 0.6.21

- The pay page reopens the payment a customer had started: the same invoice, or the same swap with its deposit address.
- A customer who paid with another coin and is owed a refund finds the refund screen on the order's pay page again, also after the order was paid another way or cancelled.
- An invoice that failed or expired says so and offers a new one.

# 0.6.20

- A payment for an older total no longer marks the order paid in full. An invoice stays payable after the order behind it changed; the plugin now compares what the invoice was made for, amount and currency, with the order as it is when the payment arrives. When they differ the transaction is set to Paid (partially) and the payment is still recorded.
- A long-running message worker picks up a changed wallet code without a restart.

# 0.6.19

- No changes to the plugin's own code. Released with the complete 0.6.19 package family.

# 0.6.18

- No changes to the plugin's own code. Released with the complete 0.6.18 package family.

# 0.6.17

- No changes to the plugin's own code. Released with the complete 0.6.17 package family.

# 0.6.16

- No changes to the plugin's own code. Released with the complete 0.6.16 package family.

# 0.6.15

- No changes to the plugin's own code. Released with the complete 0.6.15 package family.

# 0.6.14

- The plugin works on a host that turns PHP's `allow_url_fopen` off, as many shared hosts do. There, saving a wallet code failed with "Configured NWC relays are unavailable".

# 0.6.13

- The amount under the QR code keeps each amount whole. An order priced in money, such as "19,174 sats / $12.00 USD", left "USD" alone on a second line; the line now breaks beside the slash.

# 0.6.12

- After a payment, "Payment received" stays for two seconds and the customer then goes on to Shopware's own page for a finished order. Before, the pay page loaded again.
- Swaps work with a FixedFloat code from FixedFloat's own host (`ff.io`). The plugin sent its requests to the swap provider without an `Accept` header, and that host answered with an error page, so checkout offered no coins.
- `bin/console openreceive:doctor` on a new install says when the scheduled task first runs. It printed "last run never" beside "OpenReceive is ready."
- The checkout has the same size on every theme. It no longer follows the root font size a theme sets.
- Six Guzzle advisories were published between 2026-11-17 and 2026-12-17. The plugin uses the shop's own Guzzle: run `composer update guzzlehttp/guzzle guzzlehttp/psr7` to get 7.19.1 or later.

# 0.6.11

- The plugin can connect a wallet that checks the request's shape, such as Rizful. Since 0.6.8, saving such a wallet's code failed with a relay timeout, and a shop that already had one stopped creating checkouts.
- When a wallet refuses a request, its own message and code are reported at once, not a relay timeout.

# 0.6.10

- A payment made more than a minute after its invoice was made is now found when the wallet is Alby Hub. Before, the order stayed unpaid and the paid attempt was closed as not found, with the money in the wallet.
- Attempts closed that way in the last 90 days are checked against the wallet again once, on the first reconcile pass after the update. A paid one marks its order as paid.

# 0.6.9

- No changes to the plugin's own code. Released with the complete 0.6.9 package family.

# 0.6.8

- Security: wallet events from the relay are checked against the wallet's signature before they are read, and an invoice for an amount other than the order's is refused.
- An unreadable wallet row no longer lets a paid order expire, and a settlement whose delivery failed is read again by the next reconcile pass.
- Price-feed and swap-provider calls time out, a swap provider failure on a quote is a retryable 503, and malformed requests are refused before the database is read.
- A missing OpenReceive table shows "the OpenReceive tables have not been migrated". New MySQL installs store checkpoints and swap data as MEDIUMTEXT.

# 0.6.7

- OpenReceive is not offered at checkout for an order in a currency the price feeds do not quote, and the doctor names such store currencies instead of failing on them.

# 0.6.6

- No changes to the plugin's own code. Released with the complete 0.6.6 package family.

# 0.6.5

- Meets the Shopware Store's code checks: no repository calls inside loops, and the reconcile task runs every five minutes.

# 0.6.4

- First release: Bitcoin Lightning payments into your own wallet with a receive-only NWC code, on Shopware 6.6.5 and later and 6.7. The customer pays on the order's own pay page; the settled payment marks the order transaction paid. A scheduled task settles payments whose customer left the page before the payment arrived.
- Optional USDT, USDC, SOL and ETH payments through a configured swap provider, which settles to your wallet as bitcoin over Lightning.
