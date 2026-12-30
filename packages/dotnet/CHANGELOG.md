# BTCPay Server plugin changelog

## 0.4.17 — 2026-12-30

- **A wallet that refuses the connection check for any reason other than "not
  supported" fails the wallet check.** A refusal such as "unauthorized" passed
  it, and the store looked ready with a wallet that could not answer.
- **An invoice whose wallet gave no creation time is not closed as unpaid
  without one last full read of the wallet history.** Such an invoice, paid
  after its first check, could be closed for good.
- **A wallet reply to a history request that carries no result fails the
  check.** It read as "nothing was paid". A wallet row with `fees_paid: null`
  is read; it was skipped as unreadable.
- **Swaps: a provider that answers its rates address with a web page or an
  empty list counts as down, and the backup provider takes over.** The payment
  methods show the backup provider coins in the same answer.
- **Answers from swap providers and price feeds are read up to a fixed size**
  (4 MiB, 64 MiB for the rates list, 1 MiB for prices).
- **A settings request refused for its swap fields no longer saves the wallet
  first.** Settled invoices are no longer re-read every hour.
- The plugin wallet client checks the id and signature of every wallet event
  itself. An invoice time with a fraction of a second and a wallet key written
  in capital letters are read.

## 0.4.16 — 2026-12-28

- **A swap provider call no longer follows a redirect.** On a shared server a
  store owner may not point the server at a local network address, but only the
  host in the swap code was checked. A provider host that answered with a
  redirect could send the server's request on to an HTTPS address inside its
  network, together with the store's API key and signature, and the setup page
  showed the status and error message that came back. The redirect is now an
  error. Every version up to 0.4.15 followed it. Reported by Ugur Celik
  (ucsurf).

## 0.4.15 — 2026-12-26

- **One unreadable Lightning invoice no longer switches the plugin off for the
  whole server.** The checkout page read the invoice BTCPay shows without
  allowing for one it could not read, on every store with Lightning, whether
  or not that store uses OpenReceive. The page ended in the plugin's error,
  and BTCPay answers that by disabling the plugin for all stores and
  restarting. Such an invoice now simply offers no swaps.
- **No other error of the plugin's reaches BTCPay's off switch either.** What
  the plugin adds to BTCPay's checkout and invoice pages is left out of the
  page when it fails, for example while the database is away, and the plugin's
  own pages and routes answer 503. The server log has the cause as
  `request.failed`, without wallet or swap codes.

## 0.4.14 — 2026-12-17

- Tested on BTCPay Server 2.5.1 with the plugin's full browser suite. The
  plugin is still compiled against 2.4.4 and runs on 2.4.4 or later.
- **Swaps work with a FixedFloat code from FixedFloat's own host (`ff.io`).**
  Every signed request to a swap provider now carries `Accept:
  application/json`. The plugin sent no `Accept` header, .NET's `HttpClient`
  adds none, and FixedFloat's host answers such a request with 403 and an HTML
  page. With an `ff.io` code the plugin could not read the provider's coin
  list, so its swap check failed and checkout offered no coins. A Lightning
  Swap code was not affected; that host does not ask for the header. The test
  swap provider now turns away a request without the header the same way, so
  the plugin's tests see it.
- **A wallet history page with an unreadable row no longer closes an invoice
  as unpaid.** When a page of the wallet's history held a row the plugin
  could not read, beside rows it could, the walk still counted as complete. A
  watched invoice past its expiry and grace was then dropped from the watch,
  and the recovery pass recorded it as unpaid and never looked again, though
  the unreadable row could have been that invoice, paid. Such a walk now
  proves nothing: the invoice stays watched and the next refresh walks again.
- **An invoice for another amount than BTCPay asked for is refused.** The
  plugin checked the expiry of the invoice the wallet made, and not its
  amount. BTCPay counts what arrives, so a smaller invoice would have left
  its own invoice part paid after the customer paid the QR code in full.
- **Only the wallet's own info event is read.** The newest event a relay
  returned for the info request was taken without checking who signed it, so
  a relay could choose the connection's encryption, or switch the plugin
  between its push listener and polling. No reply or payment could be forged.
- **Test connection** shows the wallet's key in the short form the saved
  "Wallet connected" line uses (`1a2b3c4d…9f0e`). The whole key is in the
  tooltip.
- **An unbounded walk that starts over after a failed first page ends at the
  new refresh, not the old one.** The walk for a hash of unknown age pins its
  upper bound when it starts, so newer rows cannot shift its offsets. A walk
  whose relay failed before a second page answered starts again from the first
  page on a later refresh, and it kept the old bound. A wallet that lists a
  paid invoice by the time it was paid (Alby Hub, issue #210) has a payment
  made in between after that bound: the walk ran to its end without it and
  counted as proof that the hash was absent. The walk now takes the bound of
  the refresh it starts over in. The bounded walk of every refresh already
  ends 60 seconds after the current time and was not affected.
- The BTCPay-independent NWC and swap kernel moved into the `OpenReceive`
  class library (`packages/dotnet/OpenReceive`), which the plugin references
  and ships as `OpenReceive.dll` in its bundle. No behavior change.
- The swap request guard counts calls only for FixedFloat's own host
  (`ff.io`): 200 weight a minute, of which status and refund calls may use 50,
  so open swaps being polled can no longer use up the room for new swaps.
  Every other provider, Lightning Swap and unknown hosts included, is never
  refused locally; its 429 stops new swaps (or, on any other call, every call)
  for the wait it names. The poller returns to a refused order when that wait
  ends. Parity with the shared `swap-provider-limits` vectors.
- Wallet error normalization maps `NOT_SENT_ERROR`, `TRANSPORT_ERROR` and
  `INFO_UNAVAILABLE_ERROR` to `WALLET_UNAVAILABLE`, keeping parity with the
  shared `error-normalization` vectors.

## 0.4.13 — 2026-10-01

- **A resumed walk no longer lets expiry cleanup drop an invoice it never
  covered.** Since 0.4.12 an unbounded walk that fails partway resumes at the
  last page that answered, and a resumed walk never proves a hash absent. But
  when it ended without finding a hash, the refresh still counted as complete.
  Its offsets can skip a row when the wallet's history changes between
  refreshes, so it could run past a host-clock invoice that was paid in the
  meantime. Once that invoice was past its expiry plus 900 seconds, the memo
  stopped watching it and reported a complete walk, which lets the plugin's
  invoice recovery close it as unpaid. Before that point it stayed watched, but
  its one unbounded walk was spent, so only `lookup_invoice` or another
  invoice's walk window could still find it. Now such a hash stays watched and
  counts as unreached, so the refresh is incomplete and nothing closes it, and
  the next refresh gives it a fresh unbounded walk from offset 0. The same holds
  after a walk cut short by the page cap, and for a hash of unknown age first
  watched while another walk was being resumed: it waits for its own walk
  instead of being closed.

## 0.4.12 — 2026-10-01

- **A long or failing wallet walk can no longer starve settlement.** The same
  failure took down the SDK engines' reconcile pass this week: a wallet-history
  walk that fails partway, on a timed-out page or `RATE_LIMITED`, started over
  at offset 0 on the next refresh. It then failed at the same point again, so it
  never reached the payment and kept spending the wallet's request budget. The
  scan memo's unbounded walk, for a hash of unknown age, now resumes at the last
  page that answered. Its upper bound is pinned, so newer invoices cannot shift
  the offsets under it. A resumed walk never proves a hash absent.
- **A host-clock invoice no longer forces full-history walks.** When the
  wallet's `make_invoice` reply has no `created_at`, the stored row was restored
  after a restart as created at 0. Every refresh then walked the wallet's whole
  history for as long as that invoice was watched. Such a row is now of unknown
  age, like a hash with no stored row. It never bounds the walk window, and is
  resolved by `lookup_invoice` when granted, or else by one unbounded walk. In
  the live process the host clock no longer stands in for the wallet's creation
  time either.
- **A failed walk counts toward the refresh cadence.** Every caller used to
  retry a failed walk at once. Now they share the failure until the next
  interval, the same way the SDK engines' gate keeps a broken wallet from being
  stampeded.
- **The fastest refresh cadence is 3 s instead of 2 s** (3 s / 6 s / 12 s by
  the age of the newest live invoice). That is about a third fewer scans of the
  wallet while a checkout is fresh.
- Drop “Pay with one method only — if you already sent …, do not also pay the
  Lightning invoice.” from the swap deposit warning. The banner now only covers
  the exact amount and the network, matching the JS checkout.

## 0.4.11 — 2026-09-21

- Extend Docker restart coverage for both LN and LNURL: retain a replaced invoice
  while it is still unpaid after startup, accept its later payment, and record it
  exactly once across another restart.
- Verify in-place upgrades from the original single-table installation, including
  a missing initial migration-history entry and repeated startup. Preserve all
  legacy swap fields; document that the new invoice table does not reconstruct
  pre-upgrade mint history automatically.
- Recover historical LN and LNURL payments after prompt replacement and restart using BTCPay's original invoice/method mapping and durable host payment acknowledgment.
- Retire replaced swap instructions without abandoning provider status or refunds; add bounded invoice recovery navigation even after partial payment, expiry, or disabled swaps.
- Preserve fair provider polling under local quota denial, with database leases, distinct attempt/observation times, and additive recovery/index migrations.
- Normalize payment hashes, safely page short/mixed wallet history, authorize local relays before preflight, and redact credentials at diagnostic boundaries.
- Requires a coordinated host/worker upgrade. See the plugin's `PAYMENT-SAFETY-UPGRADE.md` for migrations, legacy-row review and account binding, and provider budget scope.

- **Push settlement survives a quiet wallet.** The notification subscription
  now opens its own relay socket. It used to hold a lease on NNostr's shared
  client pool, but the pool disposes any client that saw no new request for
  five minutes, held lease or not, and detaches every handler before the
  socket drops — so when a store's open invoices expired unpaid and the
  wallet went quiet, the subscription went deaf with nothing logged, and
  every later payment waited for the 60-second sweep (seen on the regtest
  stack as 20–40 s settlements with no `nwc.notification.received` line)
  until BTCPay happened to open a new listener. Requests still share the
  pool.
- **Minted invoices are stored, so a restart loses nothing.** The plugin now
  owns a second table, `openreceive_invoices` (migration
  `20260920000000_MintedInvoices`, applied by BTCPay at startup): one row per
  Lightning invoice it mints — payment hash, BOLT11, amount, creation and
  expiry time — committed before BTCPay shows the invoice to a payer. The
  scan memo stays a process-local cache, but after a restart a hash BTCPay
  asks about is restored from its row first, so the wallet walk starts at the
  invoice's own creation time and it closes by its own expiry, as in the
  Node, Ruby, PHP and Python engines. Before, such a hash was "of unknown
  age": a 24-hour window walk, then one walk of the whole history, and on a
  wallet that lists no unpaid invoices and grants no `lookup_invoice` a
  checkout still open across the restart was dropped from the watch set and
  its later payment never reached BTCPay. That path remains only for a hash
  with no stored row (minted before this version, or by another wallet).
  Status and settlement are not copied: BTCPay's invoices and payments stay
  the record.
- **A full page with an unusable row no longer ends a walk.** The walk
  compared the normalized page length to the page limit, so one dropped row
  on a full page read as the end of the wallet's history; it now counts the
  rows the wallet sent (shared fix and vector cases across all engines).
- `docker/restart-e2e.sh`: an invoice paid while BTCPay is down is `Settled`
  after the restart; `--failed-scan` also takes the relay down for the first
  scans, `--manual` pauses at each step.
- **A failed unbounded walk is retried.** After a restart, a hash BTCPay asks
  about that the 24-hour fallback window cannot find (and that
  `lookup_invoice` cannot serve) gets one walk of the whole history. The memo
  marked that walk as spent before it ran, so a relay failure during it left
  the hash with bounded walks only, and an invoice paid more than a day ago
  while the server was down stayed unpaid in BTCPay. The walk now counts as
  spent only once it completes; the next refresh repeats a failed one.

## 0.4.10 — published 2026-09-16

Addresses both findings of the Plugin Builder review of 0.4.8.0. The plugin
version skips 0.4.9 to match the npm and gem release of 2026-09-16; the
plugin's version stays independent of those releases.

- **Settings API no longer discloses Lightning credentials.** The
  `GET /api/v1/stores/{storeId}/openreceive/settings` route (permission
  `CanViewStoreSettings`) returned the raw first field of a store's
  Lightning connection string when the backend was not OpenReceive. For
  BTCPay's `lndhub://login:password@…` form, and for key=value strings
  written server-first, that field carried the credential — for any store on
  the installation. `lightningNode` now names only the backend type word
  (`lndhub`, `lnd-rest`, `eclair`, …), or the redacted OpenReceive string as
  before, and the helper never throws. Every other view-only response was
  audited: swap rows omit the provider token and the BOLT11, swap-connect
  codes appear as booleans only, the preflight snapshot is non-secret.
- **Every monitored invoice stays reconcilable across pagination, long
  expiry and restart.** The scan memo no longer walks a fixed 24-hour,
  500-row window. It watches the hashes BTCPay monitors (every invoice
  minted here and every hash BTCPay asks about) and walks
  `list_transactions` for exactly those, from the oldest watched pending
  invoice, stopping once every watched hash is seen — the same targeted
  reconcile pass the Node and Ruby engines run. A watched hash leaves the
  set only when the wallet's row is terminal, when a complete walk at or
  after its expiry plus 900 seconds still shows it unpaid, or when the wallet
  proves it absent. A hash a truncated walk cannot reach falls back to
  `lookup_invoice` when the wallet grants it and otherwise stays pending and
  watched; it is never closed. A hash of unknown age (asked about after a
  restart) is looked up first when granted, else walked once without a lower
  bound. Wallet capabilities, including `lookup_invoice`, are learned from
  the wallet's info event when the connection is created, so a restart no
  longer waits for a preflight. Nothing watched costs no requests, so the
  everyday request budget drops.
- Lightning invoices are minted for at most 24 hours, whatever the store's
  invoice expiration asks for: most NWC wallets allow no more, and a wallet
  that clamped a longer request would have failed the plugin's expiry check
  and left the checkout without Lightning. Saving the wallet lowers a store
  expiration above 24 hours to 24 hours so the checkout timer and the
  invoice agree; the doctor flags a setting raised afterwards.
- The doctor's "Last wallet scan" probe shows how many invoices the memo
  watches and whether any could not be reached, and "Invoice expiration
  within the scan window" became "Invoice expiration within a day".
- Regression coverage: a unit table and a docker integration test (a
  view-only API key against an lndhub backend with a known password) for the
  settings route; and, through the production client and both listeners
  against the testkit wallet: a paid invoice buried under 1,200 newer rows,
  an invoice older than 24 hours, a restarted connection with no
  capabilities recorded (with and without `lookup_invoice`), a wallet that
  ignores `offset` (fallback to `lookup_invoice`; stays Unpaid and watched
  without it), dropped notifications, and a wallet without notifications.

### Validation record — 2026-09-16

`npm run test:dotnet` passed (323 .NET tests in the SDK container).
`npm run test:btcpay:latest` passed against latest stable BTCPay 2.4.4
(source commit 2d5a0d80, matching the pinned commit): the unit suite plus the
Chromium preflight/save/reload/checkout smoke (run before the 24-hour expiry
cap was added; the cap is covered by the unit and integration suites that ran
after it). The docker regtest stack (`docker/up.sh` + `docker/test-e2e.sh`)
passed all 6 integration tests, including the new view-only-key credential
test against an `lndhub://` backend and the lowered store timer on wallet
save. `npm run check` passed. The official PluginPacker produced a 0.4.10.0
package (11 files, no host assemblies) requiring BTCPay `>=2.4.4`.
The Release build reports upstream warning NU1902 for
`Microsoft.Build.Tasks.Git` 8.0.0; it has not been suppressed.

Real payments, provider deposits/refunds, a second Alby Hub, and coexistence
with the Nostr plugin were not exercised in this release session; see
[`docs/internal/btcpay-e2e.md`](../../docs/internal/btcpay-e2e.md).

## 0.4.8 — release candidate

- Fix saving an OpenReceive wallet as the store's Lightning backend on
  BTCPay Server 2.4.4. The plugin now passes the required store argument to
  `PaymentMethodConfigValidationContext` and builds against BTCPay 2.4.4.
- Require BTCPay Server 2.4.4 or later. The receive-only NWC connection and
  wallet permissions do not need to change when upgrading from 0.4.7.
- Add a browser regression check covering wallet preflight, saving the
  backend, reloading settings, and opening a Lightning invoice checkout.
- Check compatibility against the latest stable upstream source and runtime
  automatically, in addition to the pinned BTCPay version.
- Add `npm run demo btcpayserver` for local browser testing with the root
  `.env` wallet and swap providers; `--testkit` uses funded regtest wallets.

### Validation record — 2026-09-15

`npm run test:btcpay:latest` passed for 0.4.8 against latest stable BTCPay
2.4.4: 283 .NET tests plus the Chromium preflight/save/reload/checkout smoke.
The pinned and latest source commits matched.

`npm run test:ci`, `npm run check`, and `npm run check:workflows` passed.
The official PluginPacker produced a 0.4.8.0 package requiring BTCPay
`>=2.4.4`. The Release build reports upstream warning NU1902 for
`Microsoft.Build.Tasks.Git` 8.0.0; it has not been suppressed.

Before preparing this candidate, the BTCPay 2.4.4 demo passed receive-only
Rizful NWC preflight (`nip44_v2`), saved the live wallet as the Lightning
backend, and passed browser login and both configured swap providers' read-only
catalog probes. Credentials remained absent from the setup form fields.

Real payments, provider deposits/refunds, a second Alby Hub, and coexistence
with the Nostr plugin were not exercised in this release session. Those
manual scenarios remain unverified; see
[`docs/internal/btcpay-e2e.md`](../../docs/internal/btcpay-e2e.md).
