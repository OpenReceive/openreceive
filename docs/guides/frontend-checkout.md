# Frontend checkout

Create the order on your own server, then pass its id to the UI. The browser
never receives NWC, provider credentials, or `swap_data`. It never chooses the
charged amount either.

```tsx
const order = await createMyOrder(cart);
return <Checkout reference={order.id} prefix="/openreceive" />;
```

`<Checkout>` talks to the OpenReceive routes you already mounted under
`prefix`. Your app owns the order-creation route. It also owns the
authorization that those requests pass through.

1. **On mount** it calls `prepareCheckout` (POST `/checkouts/prepare`). That
   locks the amount and returns the payment methods. It does not create a
   Lightning invoice yet.
2. **Bitcoin** calls `requestCheckout` (POST `/checkouts`) to mint or reuse a
   bolt11.
3. **A swap asset** starts a swap (POST `/swaps`) instead.
4. **Later status and swap calls** send the same reference plus the
   `payment_hash`. Your `authorize` hook still runs.

`prefix` is the path you mounted the router at. In the example it is
`/openreceive`. Every browser URL is `prefix` plus a fixed path, so you have
nothing else to keep in sync. If the router sits inside another mount, such as
`app.use("/api", openReceiveExpress(...))`, pass `/api/openreceive`.

Pass `polling={false}` to render a snapshot without polling.

Your application API serves order summaries and resume pages. OpenReceive
does not.

## Props that matter

Full list: [API reference → Browser & React](api-reference.md#browser--react).

- `reference`: the order id, for create mode (the usual path). Or pass
  `checkout` for a snapshot you already loaded.
- `prefix`: the mount path, as the browser sees it.
- `csrfHeader`: the name of the header that carries the page's
  `<meta name="csrf-token">` value on every request. The meta tag name is
  fixed. Only the header name varies by framework:
  - Rails and Laravel read the default `X-CSRF-Token` and need nothing.
  - Django reads `X-CSRFToken`.
  - WordPress REST reads `X-WP-Nonce`.

  The prop has the same name in all four wrappers. On the custom element it is
  `csrf-header`.
- `fetch` (React, 0.4.25 or newer): the fetch every checkout request goes
  through, polling and swaps included. The default sends the page's cookies.
  If your sign-in is a bearer token kept in the browser, pass a fetch that
  adds the `Authorization` header, so `authorize` sees the same user on every
  call. The custom element always uses the page's own fetch.
- `onSettled`, `onError`, `onState`: settlement, failures, and every attempt
  the checkout watches. If you want the payer to come back to a refund later,
  save the swap `payment_hash` from `onState` on your order row.
- `syncUrl` (boolean, off by default): push `{resumePathPrefix}/{reference}`
  (default `/checkout/:reference`) into the address bar. Your server must then
  serve the checkout at that path. `routeReference` says your router already
  put the order in the URL, and skips the push. `resumePathPrefix` is one
  path segment, such as `/checkout`. A nested path such as `/shop/checkout`
  throws: own the URL yourself and pass `routeReference`.
- `resumable`: whether a closed tab has a URL that brings the payer back. The
  checkout infers it from `syncUrl` / `routeReference`, and `refundOnly` means
  yes. Set it yourself when
  the checkout sits on the order's own page, which the component cannot see. It decides which
  warning the refund screen shows. See [Checkout UX → The refund screens](checkout-ux.md#the-refund-screens).
- `resumePaymentHash`: after prepare, reopen that attempt instead of showing
  the method grid. `/checkouts/prepare` returns no attempts. If the server will
  not serve the hash, the checkout ignores it. It is read when the checkout
  opens: changing it on an open checkout restarts nothing. See [Swap refunds](swap-refunds.md).
  The custom element takes these as attributes; see
  [The way back to a refund](#the-way-back-to-a-refund).
- `refundOnly` (with `reference` and `resumePaymentHash`): show only that swap
  attempt's refund screens, for an order that takes no payment any more. It
  renders nothing when no refund is owed. See
  [A refund on an order that is closed](#a-refund-on-an-order-that-is-closed).
- `theme`, `themeToggle`, `defaultTheme`, `children`, `components`,
  `classNames`: the look around the payment UI. See [Theme](#theme) below.
  `children` and `components` / `classNames` are React-only. Vue, Svelte, and
  Angular wrap the same custom element.

There is no image prop. Everything the checkout draws ships inside the
JavaScript: the payment-method icons, the wallet logos and the pay tutorials.
You have no image file to copy or serve and no asset option to set, with any
bundler or none. Deploy the complete JavaScript and CSS build output, including
generated JavaScript chunks. Code-splitting builds may load tutorial
screenshots the first time a tutorial opens. Single-file builds include them
up front. If your Content-Security-Policy has a strict `img-src`, allow `data:`
([Provider registry](provider-registry.md#assets)).

To use the same engine with your own layout, use `useCheckout`, the hook behind
`<Checkout>`. It returns the live snapshot, status labels, and
`copyInvoice` / `retry`. Use `checkoutLabels` for any string you put on the
screen.

Importing `@openreceive/react` plus its `styles.css` adds roughly 530 kB
minified (~150 kB gzipped) to a production chunk. If that size matters for the
rest of your site, lazy-load the checkout route so only payers download it.

## Without a bundler

If your site has no JS build step, use the standalone build. Examples are a
WordPress plugin, a Django template, or a plain PHP page. `@openreceive/elements`
ships the standalone build under `dist/standalone/`. You can also get it from
npm with `import "@openreceive/elements/standalone/openreceive-checkout.js"`.
Every GitHub release attaches it as `standalone-checkout-<version>.tar.gz`. It
is two files plus a manifest:

- `openreceive-checkout.js`: one self-contained ES module. It inlines every
  `@openreceive/*` dependency. It registers `<openreceive-checkout>` and
  `<openreceive-theme-toggle>` as soon as it loads, and still exports the
  package's named API. Identifiers are not mangled. Only whitespace is
  minified. A source map sits beside it.
- `openreceive-checkout.css`: the same scoped stylesheet as `styles.css`.
- `MANIFEST.json`: the workspace version and a SHA-256 hash per file. Use it to
  check a copied tree against the release it came from.

Copy the directory somewhere your server serves static files from, and add two
tags:

```html
<link rel="stylesheet" href="/static/openreceive/openreceive-checkout.css" />
<script type="module" src="/static/openreceive/openreceive-checkout.js"></script>

<openreceive-checkout
  reference="ord_123"
  prefix="/openreceive"
></openreceive-checkout>
```

That is all you serve. Everything the checkout draws is inside
`openreceive-checkout.js`: the payment-method icons, the wallet logos and the
pay tutorials. The standalone bundle is one file, so the tutorials are not a
separate chunk here. If your Content-Security-Policy has a strict `img-src`,
allow `data:` ([Provider registry → Assets](provider-registry.md#assets)).

The build is reproducible. Running `npm run build:packages` in the
[repository](https://github.com/openreceive/openreceive) regenerates the
directory from the same commit, using
`tools/package/build-standalone-elements.mjs`. `npm run check:standalone`
checks a copy against its manifest.

### The way back to a refund

With swaps on, a payer may have to come back to this page for a refund. See
[Swap refunds](swap-refunds.md) for why. The element has the same controls as
React's `<Checkout>`, as attributes and one event:

| React prop | `<openreceive-checkout>` |
| --- | --- |
| `syncUrl`, `resumePathPrefix`, `routeReference` | `sync-url`, `resume-path-prefix`, `route-reference` |
| `resumable` | `resumable` |
| `resumePaymentHash` | `resume-payment-hash` |
| `resumePaymentRail` | `resume-payment-rail` |
| `onState` | the `openreceive-state` event, with the snapshot at `event.detail.state` |

A server-rendered app usually serves the checkout on the order's own page
already, such as `/orders/ord_123`. Say so with `resumable`. Then keep the
swap's payment hash on the order row, and render it back on the next visit:

```html
<openreceive-checkout id="checkout" reference="ord_123" prefix="/openreceive" resumable
  resume-payment-hash="SAVED_HASH"></openreceive-checkout>
<script type="module">
  const checkout = document.getElementById("checkout");
  let saved = checkout.getAttribute("resume-payment-hash");
  // A new swap's hash goes to the order row, through a route of your own.
  checkout.addEventListener("openreceive-state", ({ detail: { state } }) => {
    if (state.rail !== "swap" || !state.payment_hash || state.payment_hash === saved) return;
    saved = state.payment_hash;
    fetch("/orders/ord_123/swap-hash", {
      method: "POST",
      headers: { "X-CSRF-Token": document.querySelector('meta[name="csrf-token"]')?.content ?? "" },
      body: new URLSearchParams({ payment_hash: saved }),
    });
  });
</script>
```

`SAVED_HASH` is the order row's `swap_payment_hash`, empty until the order has
one. `/orders/:id/swap-hash` is your own route: it checks that the order
belongs to this payer, as your order page does, and that the hash is 64 hex
characters, then saves it. Send the CSRF header your framework reads, or none.
Do not keep the hash in `localStorage`: a payer who comes back in another
browser, or after clearing site data, would land on the payment methods with
the refund off-screen. The checkout ignores a hash the server will not serve,
so a stale one does no harm.

If the page has no per-order URL, add `sync-url`, a boolean like React's
`syncUrl`. The element then pushes `{resume-path-prefix}/{reference}` (default
`/checkout/ord_123`) into the address bar, and your server has to serve the
checkout at that path.

### A refund on an order that is closed

An order can close while one of its swap attempts still owes the payer a
refund. The payer paid again another way, or the order was cancelled or
expired, and the coins for the first attempt arrived late. An ordinary
checkout cannot show that refund: a closed order has nothing to prepare, and a
paid one shows its receipt.

Refund-only mode can. Give the checkout the order, the attempt's payment hash
and `refund-only` (React and the wrappers: `refundOnly`):

```html
<openreceive-checkout refund-only hidden reference="ord_123" prefix="/openreceive"
  resume-payment-hash="SAVED_HASH"></openreceive-checkout>
```

```tsx
<Checkout refundOnly reference="ord_123" resumePaymentHash={savedHash} />
```

What it does:

- It asks `swaps/status` for that attempt and nothing else. It never prepares
  or creates a checkout and never checks for a payment.
- It shows a refund to request, a refund on its way, or a refund that was
  sent. The form is the one the checkout has: the payer types an address,
  reviews it, confirms.
- In every other case it shows nothing: a swap nobody paid into, one that
  completed, an attempt your `authorize` refuses, a server that does not
  answer. There is no error screen. The element is empty and sets `hidden` on
  itself; React renders nothing. The element owns `hidden` in this mode, so
  you may print it in your HTML, as above, and the element removes it when
  there is a refund to show.
- It asks again every 15 seconds while a refund screen is up, and stops once
  the refund was sent. `poll-interval-ms` / `pollIntervalMs` changes the pace.
- It never fires `openreceive-settled` or `openreceive-state` (`onSettled`,
  `onState`). Once a refund screen is up, `openreceive-error` (`onError`)
  reports a failed poll or refund request, and the screen stays.
- The refund screen tells the payer to bookmark this page, and shows its
  URL: the order's own page is the way back. You need not add `resumable`.
  `resumable="false"` (React: `resumable={false}`) says the page will not be
  there later, and the screen then says to finish before closing the tab.
- `resume-payment-rail`, `metadata`, `sync-url` and the order slot do nothing
  here.

One element shows one attempt. If an order has several old swap attempts,
render one element for each. On a page that also has the order's real
checkout, select that one with `openreceive-checkout:not([refund-only])`.

Whoever can open the page can send a waiting refund to an address they type.
Render refund-only only on a page the order's owner alone can open: behind
their sign-in, or behind a secret in the URL that only they have. An order
number alone is not enough. Your `authorize` hook decides the same way for
`swap.read` and `swap.refund` as for the rest of the checkout.

Changing `refund-only` or, in this mode, `resume-payment-hash` on a live
element starts it again in the new mode or on the new attempt.

## Theme

The checkout sets `data-theme="light"` / `"dark"` on its root and styles
itself from CSS variables under it. It picks the theme in this order:

1. the payer's stored choice (`localStorage["openreceive.theme"]`)
2. `defaultTheme`
3. the system `prefers-color-scheme`

The stylesheet never reaches outside that root. Every rule in `styles.css` is
scoped to `data-openreceive-root`. The checkout, the theme toggle and the
wrapper shell each set that attribute on themselves. Your page keeps its own
resets, headings, buttons and theme variables, whatever order the stylesheets
load in.

The other direction is only partly protected. The styles in `styles.css` sit in
cascade layers, and a plain rule of your page outside any `@layer` (`form {
display: grid }`, `* { padding: 0 }`) beats them inside the checkout too. The
checkout's own buttons and text fields are the exception: a rule that names
elements only, like the `button { padding: 0 }` of Tailwind 3 and many CSS
resets, does not change them. The filled main button still takes its fill and
text colour from such a rule.

The `<openreceive-checkout>` element draws in a shadow root, which page rules
never reach; the React, Vue, Svelte and Angular components and the
transaction-details panel draw in the page. Keep your bare element rules off
them: move them into the `base` layer (`@layer base { button { … }
}`, the layer name the checkout's own resets use, so the checkout's later
layers win), scope them to your own containers, or exclude
`:where([data-openreceive-root], [data-openreceive-root] *)`.

If the page that embeds the checkout always uses one theme, lock it and skip
all of that:

```tsx
<Checkout reference={order.id} prefix="/openreceive" theme="dark" />
```

```html
<openreceive-checkout reference="ord_123" theme="dark"></openreceive-checkout>
```

The lock wins over the stored preference and any ancestor `ThemeScope`. It
also hides the toggle, because a locked theme has nothing to toggle.
`theme="system"` locks to `prefers-color-scheme` alone.

`themeToggle={false}` hides the packaged toggle button. The checkout still sets
and styles its resolved theme.

`defaultTheme` is only the starting point until the payer makes a choice. Use
`theme` when your site, not the payer, makes the decision.

Server-rendered pages paint the default theme before the stored preference
applies on mount. To avoid that one-frame flash, pass `theme` or a
server-readable `storage`.

The "Creating checkout…" and "Could not start checkout." screens, shown before
a checkout is created, use the same resolved theme.

## Layout and surface

The checkout lays itself out by its **own width**, not the viewport's. Its
root is a CSS size query container (`container-type: inline-size`, named
`openreceive`). Every internal breakpoint is a container query at the usual
values:

- one column of payment methods under 40rem of checkout width
- two columns from 40rem
- three from 48rem
- four from 64rem
- the two-column wallet list from 48rem

So a checkout mounted in a 560px card on a 1280px page lays out like a 560px
screen. You only need to do one thing: give the root a width. It is a
block-level element, so any normal container works. As a flex or grid item,
add `flex: 1` / `width: 100%`. An inline-size container cannot size itself from
its contents. Container queries and `cqw` units have worked in every browser
since 2023.

The root paints the theme's `base-100` surface, and adds its own padding and
rounded corners (`p-4`, `rounded-box`). You can change both on
`[data-openreceive-root]`:

- If you draw your own card around the checkout and want no second surface,
  set `--root-bg: transparent`.
- For a tighter or looser inset, override `padding`.

Both work because on the root element every rule in the shipped stylesheet is
wrapped in `:where()` and adds **zero specificity**. Any selector of yours,
however plain, wins on the same property. We promise to keep it that way for
compatibility.

Inside the root, rules carry the `[data-openreceive-root]` attribute, one step
of specificity. A same-named utility from your page's own Tailwind (`.hidden`,
`.grid`, `.p-3`) cannot rearrange the checkout. To restyle something inside it,
write your rule outside any `@layer`: unlayered CSS beats layered CSS whatever
the specificity. For a button or a text field, use a class, an attribute or an
id in the selector (`.btn { … }`, `[data-openreceive-root] button { … }`).

Serve the compiled `styles.css` without Tailwind processing. Import it from
JavaScript with a CSS-capable bundler, or use a plain `<link rel="stylesheet">`.
Do not `@import` it into your own Tailwind entry file. Its low-specificity
rules let your styles override checkout styles. Scoping does not prevent
that.

For a custom element in a flex or grid layout, give the host a width:

```css
openreceive-checkout { display: block; width: 100%; }
```

## Show the payer what they are buying

Return a `description` beside the price. Both drop-ins print it above the
amount on every screen. It also becomes the invoice memo, so the payer's wallet
shows it too:

```ts
amountFor: async (reference) => {
  const order = await orders.find(reference);
  if (order === null) return null;
  return {
    currency: "USD",
    value: order.total,
    description: `${order.lines.length} items from the shop`,
  };
},
```

```ruby
config.amount_for = lambda do |reference|
  order = Order.find_by(id: reference)
  order && { currency: "USD", value: order.total.to_s,
             description: "#{order.line_items.size} items from the shop" }
end
```

It is one display string. It travels only in the prepare and create
responses, never in a request body.

For a richer summary, pass markup. React takes `children` as a node or a
render prop:

```tsx
<Checkout reference={order.id} prefix="/openreceive">
  {(model) => (
    <ul className="order-lines">
      {cart.lines.map((line) => (
        <li key={line.id}>
          {line.quantity} × {line.name}
        </li>
      ))}
    </ul>
  )}
</Checkout>
```

Children add to the payment UI. They render above it and never replace it.
That is the same position as the custom element's `order` slot. To build your
own checkout instead, use `useCheckout` or the headless API, not `children`.

The custom element uses a named slot:

```html
<openreceive-checkout reference="ord_123" prefix="/openreceive">
  <ul slot="order" class="order-lines">
    <li>2 kg Ataulfo mangoes</li>
  </ul>
</openreceive-checkout>
```

## Showing the payer their receipt

`<TransactionDetails>` is the collapsible panel that shows the payment hash and
deposit txid. `@openreceive/elements` offers the same panel as
`renderTransactionDetailsHtml` / `createTransactionDetailsElement`.
`<Checkout>` already renders it. You can also mount it on your order page,
from the order's settled attempt in your `openreceive_payments` table (the
row whose `reference` is the order's and whose `status` is `settled`):

```tsx
// paid: SELECT reference, payment_hash, paid_at FROM openreceive_payments
//       WHERE reference = ? AND status = 'settled'
<TransactionDetails
  state={{ reference: paid.reference, payment_hash: paid.payment_hash, settled_at: paid.paid_at }}
/>
```

`settled_at` is Unix seconds, as `paid_at` is in the SQL table. Django's
`OpenReceivePayment.paid_at` is a `datetime`: pass `int(paid_at.timestamp())`.

## Building your own UI

The drop-in already follows the rules for what payers see. If you replace it,
following those rules is your job. [Checkout UX](checkout-ux.md) is the short
list, and [Headless checkout](headless-checkout.md) is the API.

Use `resumePaymentRail="lightning"` (HTML: `resume-payment-rail="lightning"`)
with a host-selected pending Lightning hash to reopen its invoice through the
normal serialized create/reuse path. Omit the rail for existing swap recovery.
Near expiry the create policy may replace a Lightning invoice; swap recovery
continues to load the exact historical attempt for refunds.
