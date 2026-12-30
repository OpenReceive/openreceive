// Rendered-behavior coverage for the React checkout: the rules that used to be
// guarded by regex-matching the package source (dependency-array text), which passed
// while the behavior they described was broken.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://harness.local/" });

process.env.LOG_LEVEL ??= "error";

const assert = (await import("node:assert/strict")).default;
const test = (await import("node:test")).default;
const { createLifecycleStack, until } = await import("./helpers/lifecycle-harness.mjs");
const { invoice } = await import("./helpers/react-fixtures.mjs");
const React = (await import("react")).default;
const { createRoot } = await import("react-dom/client");
const { renderToStaticMarkup } = await import("react-dom/server");
const { Checkout, CheckoutProvider, CopyInvoiceButton, InvoiceSummary, PaymentWizard, ThemeScope } =
  await import("../packages/js/react/src/index.ts");
const { useCheckoutSession } = await import("../packages/js/react/src/checkout-session.ts");
const { OPENRECEIVE_THEME_STORAGE_KEY, checkoutLabels } = await import(
  "../packages/js/browser/src/headless.ts"
);

// Several tests stub globalThis.fetch; restore the real one between tests so a
// stub never leaks past the test that installed it.
const originalGlobalFetch = globalThis.fetch;
test.afterEach(() => {
  globalThis.fetch = originalGlobalFetch;
});

function mount(element) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  root.render(element);
  return {
    container,
    text: () => container.textContent ?? "",
    buttons: () => [...container.querySelectorAll("button")],
    button: (label) =>
      [...container.querySelectorAll("button")].find((candidate) =>
        (candidate.textContent ?? "").replace(/\s+/g, " ").trim().startsWith(label),
      ),
    unmount() {
      root.unmount();
      container.remove();
    },
  };
}

/** Let React flush its passive effects (they are scheduled as a macrotask). */
function flush() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * The payer's whole way into a one-network coin: its tile, then Continue. The
 * tile only opens the coin's review step; Continue is what starts the swap.
 */
async function payWithCoin(handle, label) {
  (await until(() => handle.button(label), { label: `${label} tile` })).click();
  const next = await until(
    () => {
      const button = handle.button(checkoutLabels.continue);
      return button !== undefined && !button.disabled && button;
    },
    { label: `Continue for ${label}` },
  );
  next.click();
}

test("inline host callbacks do not restart the poll controller on every render", async () => {
  // The controller reloads state as soon as it is created. Keeping any of the
  // caller's callbacks (refreshStatus, logger, onError, onState, onSettled) in the
  // effect's dependency list therefore turned each parent render into another
  // teardown + status request, which is a request loop under any parent that
  // setStates from onState/onSettled. Every callback here is inline on purpose:
  // a new function identity on every render.
  let refreshCalls = 0;
  let renders = 0;
  const snapshot = invoice({ invoice_id: "or_inv_inline_refresh" });

  function Rerendering() {
    const [tick, setTick] = React.useState(0);
    renders += 1;
    React.useEffect(() => {
      if (tick < 10) setTick(tick + 1);
    });
    return React.createElement(CheckoutProvider, {
      checkout: snapshot,
      refreshStatus: async () => {
        refreshCalls += 1;
        return null;
      },
      logger: () => undefined,
      onError: () => undefined,
      onState: () => undefined,
      onSettled: () => undefined,
      children: () => null,
    });
  }

  const handle = mount(React.createElement(Rerendering));
  try {
    await until(() => renders > 10, { label: "parent re-renders" });
    await flush();
    assert.equal(
      refreshCalls,
      1,
      "the controller must be created once and reload state once, not once per render",
    );
  } finally {
    handle.unmount();
  }
});

test("polling: false starts no status requests while polling: true does", async () => {
  // Both mount in the same commit, so the enabled counter reaching 1 proves effects ran
  // and makes the disabled assertion deterministic instead of wall-clock.
  let enabledCalls = 0;
  let disabledCalls = 0;
  const handle = mount(
    React.createElement(
      React.Fragment,
      null,
      React.createElement(CheckoutProvider, {
        key: "enabled",
        checkout: invoice({ invoice_id: "or_inv_polling_on" }),
        refreshStatus: async () => {
          enabledCalls += 1;
          return null;
        },
        children: () => null,
      }),
      React.createElement(CheckoutProvider, {
        key: "disabled",
        checkout: invoice({ invoice_id: "or_inv_polling_off" }),
        polling: false,
        refreshStatus: async () => {
          disabledCalls += 1;
          return null;
        },
        children: () => null,
      }),
    ),
  );
  try {
    await until(() => enabledCalls > 0, { label: "status refresh with polling enabled" });
    assert.equal(disabledCalls, 0);
  } finally {
    handle.unmount();
  }
});

test("a bare snapshot Checkout polls status via the default prefix", async () => {
  // Parity with the element (docs/internal/wrapper-parity.md): `prefix` defaults to
  // /openreceive, so <Checkout checkout={snapshot}> with no prefix at all must still
  // poll. It used to derive its poll URL only when a prefix was supplied and silently
  // never polled.
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    return new Response(JSON.stringify({ status: "pending" }), {
      headers: { "Content-Type": "application/json" },
    });
  };
  const handle = mount(
    React.createElement(Checkout, {
      checkout: invoice({ invoice_id: "or_inv_default_prefix_poll" }),
      paymentWizard: false,
      themeToggle: false,
    }),
  );
  try {
    await until(() => requests.some((url) => url.endsWith("/openreceive/payments/check")), {
      label: "status poll against the default prefix",
    });
  } finally {
    handle.unmount();
    globalThis.fetch = originalFetch;
  }
});

test("the default checkout wires controller actions into its buttons", async () => {
  const written = [];
  const copied = [];
  let model;
  const handle = mount(
    React.createElement(CheckoutProvider, {
      checkout: invoice({ invoice_id: "or_inv_actions", invoice: "lnbc-actions" }),
      clipboard: { writeText: async (value) => void written.push(value) },
      onCopy: () => copied.push(true),
      children: (checkout) => {
        model = checkout;
        return null;
      },
    }),
  );
  try {
    await until(() => model !== undefined, { label: "checkout model" });
    await model.copyInvoice();
    assert.deepEqual(written, ["lnbc-actions"]);
    assert.deepEqual(copied, [true]);
  } finally {
    handle.unmount();
  }
});

test("a refused Copy invoice says so on the button", async () => {
  const errors = [];
  const execCommand = document.execCommand;
  document.execCommand = () => false;
  const handle = mount(
    React.createElement(CopyInvoiceButton, {
      invoice: "lnbc-refused",
      logger: false,
      clipboard: { writeText: async () => Promise.reject(new Error("NotAllowedError")) },
      onError: (error) => errors.push(error),
    }),
  );
  try {
    (
      await until(() => handle.button(checkoutLabels.copyInvoice), { label: "Copy invoice" })
    ).click();
    await until(() => handle.button(checkoutLabels.copyFailed), {
      label: "the refusal on the button",
    });
    assert.equal(errors.length, 1, "the host still hears the error");
    assert.ok(handle.container.querySelector("[data-or-copied-icon]") === null, "no check mark");
  } finally {
    handle.unmount();
    document.execCommand = execCommand;
  }
});

test("a browser that refuses the tutorial's copy leaves the payer a way on", async () => {
  const errors = [];
  const execCommand = document.execCommand;
  document.execCommand = () => false;
  const handle = mount(
    React.createElement(PaymentWizard, {
      invoice: "lnbc-tutorial",
      clipboard: { writeText: async () => Promise.reject(new Error("NotAllowedError")) },
      onError: (error) => errors.push(error),
    }),
  );
  try {
    (await until(() => handle.button("Bitcoin"), { label: "method grid" })).click();
    (
      await until(
        () =>
          handle
            .buttons()
            .find(
              (button) =>
                button.textContent === "How To Pay" &&
                button.closest("article")?.querySelector("h4")?.textContent === "Strike",
            ),
        { label: "Strike's tutorial button" },
      )
    ).click();
    const dialog = await until(() => handle.container.querySelector("[role='dialog']"), {
      label: "tutorial dialog",
    });
    dialog.querySelector("ol button").click();
    const field = await until(() => dialog.querySelector("ol input"), {
      label: "the invoice field",
    });
    assert.equal(field.value, "lnbc-tutorial");
    assert.ok(field.readOnly);
    assert.match(dialog.textContent, new RegExp(checkoutLabels.tutorialCopyByHand));
    assert.equal(dialog.querySelectorAll("ol > li > div + div").length, 4, "the steps opened");
    assert.ok(
      [...dialog.querySelectorAll("button")].some(
        (button) => button.textContent === checkoutLabels.tutorialDone,
      ),
    );
    assert.deepEqual(errors, [], "the payer goes on, so the host hears no error");
  } finally {
    handle.unmount();
    document.execCommand = execCommand;
  }
});

test("the tutorial's first step is the copy, and then the whole route shows", async () => {
  const written = [];
  const handle = mount(
    React.createElement(PaymentWizard, {
      invoice: "lnbc-tutorial",
      clipboard: { writeText: async (value) => void written.push(value) },
    }),
  );
  try {
    (await until(() => handle.button("Bitcoin"), { label: "method grid" })).click();
    const open = await until(
      () =>
        handle
          .buttons()
          .find(
            (button) =>
              button.textContent === "How To Pay" &&
              button.closest("article")?.querySelector("h4")?.textContent === "Strike",
          ),
      { label: "Strike's tutorial button" },
    );
    open.click();
    const dialog = await until(() => handle.container.querySelector("[role='dialog']"), {
      label: "tutorial dialog",
    });
    const inDialog = (label) =>
      [...dialog.querySelectorAll("button")].find((button) => button.textContent === label);
    await flush();
    assert.deepEqual(written, [], "opening the tutorial copies nothing");

    const copy = () => dialog.querySelector("ol button");
    const walletRows = () => [...dialog.querySelectorAll("ol > li > div:first-child")];
    const frames = () => dialog.querySelectorAll("ol > li > div + div").length;
    assert.equal(copy().textContent, `1${checkoutLabels.copyInvoice}`);
    assert.equal(walletRows().length, 4);
    assert.ok(walletRows().every((row) => row.className.includes("opacity-40")));
    assert.equal(frames(), 0);
    assert.ok(inDialog(checkoutLabels.tutorialDone) === undefined);

    copy().click();
    await until(() => written.length === 1, { label: "the copy" });
    assert.deepEqual(written, ["lnbc-tutorial"]);
    await until(() => copy().textContent === `1${checkoutLabels.tutorialInvoiceCopied}`, {
      label: "the copied note",
    });

    // The whole route shows at once.
    assert.doesNotMatch(copy().className, /btn-lg/);
    assert.ok(walletRows().every((row) => !row.className.includes("opacity-40")));
    assert.equal(frames(), 4);
    assert.ok(inDialog(checkoutLabels.tutorialDone) !== undefined);
    assert.ok(inDialog("Next") === undefined, "there is no Next button");
  } finally {
    handle.unmount();
  }
});

test("copy feedback appears on click and resets itself", async (t) => {
  const snapshot = invoice({ invoice_id: "or_inv_copy_ui", invoice: "lnbc-copy-ui" });
  const written = [];
  const hadClipboard = globalThis.navigator.clipboard !== undefined;
  globalThis.navigator.clipboard ??= { writeText: async (value) => void written.push(value) };
  t.after(() => {
    if (!hadClipboard) delete globalThis.navigator.clipboard;
  });
  const handle = mount(
    React.createElement(Checkout, { checkout: snapshot, paymentWizard: false, polling: false }),
  );
  try {
    const copy = await until(() => handle.button(checkoutLabels.copyInvoice), {
      label: "copy button",
    });
    // useTransientValue only owns a reset timer once its passive effect has run;
    // until then showValue takes the controller-less branch, which sets the label
    // and schedules nothing. Clicking before the flush therefore produces feedback
    // that never clears — the timeout this test hit on CI, passing on re-run
    // because the effect happened to land first. The button renders before that
    // effect, so waiting for it is not enough.
    await flush();
    copy.click();
    await until(() => handle.text().includes(checkoutLabels.copied), {
      label: "copied feedback",
    });
    // The feedback is transient: it must clear itself without another click.
    await until(() => !handle.text().includes(checkoutLabels.copied), {
      label: "copied feedback reset",
    });
  } finally {
    handle.unmount();
  }
});

test("the checkout renders no link that opens a wallet", () => {
  const snapshot = invoice({ invoice_id: "or_inv_no_wallet_link", invoice: "lnbc-no-wallet-link" });
  const html = renderToStaticMarkup(
    React.createElement(Checkout, { checkout: snapshot, paymentWizard: false }),
  );
  assert.doesNotMatch(html, /Open Wallet/);
  assert.doesNotMatch(html, /href="lightning:/);
});

test("the invoice summary renders the payment hash instead of leaking it as an attribute", () => {
  const html = renderToStaticMarkup(
    React.createElement(InvoiceSummary, {
      amountLabel: "200 sats",
      paymentHashLabel: "aaaaaaaa...aaaaaaaa",
      classNames: { paymentHash: "host-hash" },
    }),
  );

  assert.match(html, /aaaaaaaa\.\.\.aaaaaaaa/);
  assert.match(html, /host-hash/);
  assert.doesNotMatch(html, /paymentHashLabel=/i);
});

test("theme scope renders keyed children without React warnings", () => {
  const warnings = [];
  const originalError = console.error;
  console.error = (...args) => warnings.push(args.join(" "));
  try {
    renderToStaticMarkup(
      React.createElement(
        ThemeScope,
        { themeToggle: true },
        React.createElement("span", null, "scoped"),
      ),
    );
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(warnings, []);
});

test("a standalone checkout owns its theme toggle and flips data-theme", async () => {
  // Canonical default across the wrappers: themeToggle is on unless the host opts out.
  const snapshot = invoice({ invoice_id: "or_inv_theme_toggle", invoice: "lnbc-theme-toggle" });
  const handle = mount(React.createElement(Checkout, { checkout: snapshot, polling: false }));
  try {
    const toggle = await until(
      () => handle.container.querySelector("[data-openreceive-theme-toggle]"),
      { label: "theme toggle" },
    );
    assert.ok(handle.container.querySelector("[data-openreceive-theme='light']"));
    toggle.click();
    await until(() => handle.container.querySelector("[data-openreceive-theme='dark']") !== null, {
      label: "toggled theme",
    });
  } finally {
    handle.unmount();
    globalThis.localStorage.removeItem(OPENRECEIVE_THEME_STORAGE_KEY);
  }
});

test("the theme prop locks the checkout over the stored preference and hides the toggle", async () => {
  // A host embedding the checkout in a page it knows is dark passes theme="dark"
  // and is done — the payer's stored choice, defaultTheme, and the toggle all
  // lose to the lock.
  globalThis.localStorage.setItem(OPENRECEIVE_THEME_STORAGE_KEY, "light");
  const snapshot = invoice({ invoice_id: "or_inv_theme_lock", invoice: "lnbc-theme-lock" });
  const handle = mount(
    React.createElement(Checkout, { checkout: snapshot, polling: false, theme: "dark" }),
  );
  try {
    await until(() => handle.container.querySelector("[data-openreceive-theme='dark']") !== null, {
      label: "locked theme",
    });
    assert.ok(handle.container.querySelector("[data-openreceive-theme-toggle]") === null);
  } finally {
    handle.unmount();
    globalThis.localStorage.removeItem(OPENRECEIVE_THEME_STORAGE_KEY);
  }
});

test("themeToggle={false} hides the control but still stamps data-theme", async () => {
  // Hiding the toggle used to unstyle the widget: ownsTheme gated both the
  // button and the data-theme stamp, so opting out of the control rendered a
  // themeless checkout.
  const snapshot = invoice({ invoice_id: "or_inv_theme_stamp", invoice: "lnbc-theme-stamp" });
  const handle = mount(
    React.createElement(Checkout, { checkout: snapshot, polling: false, themeToggle: false }),
  );
  try {
    await until(() => handle.container.querySelector("[data-openreceive-theme]") !== null, {
      label: "stamped theme without toggle",
    });
    assert.ok(handle.container.querySelector("[data-openreceive-theme-toggle]") === null);
  } finally {
    handle.unmount();
  }
});

test("the checkout theme survives hydration without a server/client mismatch", async () => {
  // Reading localStorage/matchMedia during the first render made SSR hosts hydrate a
  // different data-theme than they served.
  globalThis.localStorage.setItem(OPENRECEIVE_THEME_STORAGE_KEY, "dark");
  const snapshot = invoice({ invoice_id: "or_inv_theme_ssr", invoice: "lnbc-theme-ssr" });
  const element = React.createElement(Checkout, { checkout: snapshot, polling: false });
  const serverHtml = renderToStaticMarkup(element);
  assert.match(serverHtml, /data-openreceive-theme="light"/);

  const container = document.createElement("div");
  container.innerHTML = serverHtml;
  document.body.appendChild(container);
  const warnings = [];
  const originalError = console.error;
  console.error = (...args) => warnings.push(args.join(" "));
  const { hydrateRoot } = await import("react-dom/client");
  const root = hydrateRoot(container, element);
  try {
    await flush();
    assert.deepEqual(
      warnings.filter((entry) => /hydrat/i.test(entry)),
      [],
    );
    // After mount the stored preference wins.
    await until(() => container.querySelector("[data-openreceive-theme='dark']") !== null, {
      label: "stored theme applied after mount",
    });
  } finally {
    console.error = originalError;
    root.unmount();
    container.remove();
    globalThis.localStorage.removeItem(OPENRECEIVE_THEME_STORAGE_KEY);
  }
});

test("create mode keeps one checkout view across the deferred Lightning mint", async () => {
  // Swapping the rendered shell when the bolt11 arrives remounted PaymentWizard and
  // reset its selection, so the method grid reappeared over the fresh invoice.
  const stack = await createLifecycleStack();
  globalThis.fetch = stack.fetchStub;
  stack.addOrder("order-mint", 2000);
  const handle = mount(React.createElement(Checkout, { reference: "order-mint" }));
  try {
    const bitcoin = await until(() => handle.button("Bitcoin"), { label: "method grid" });
    bitcoin.click();
    await until(() => handle.text().includes(checkoutLabels.switchPaymentMethod), {
      label: "wizard breadcrumb after selecting Bitcoin",
    });
    await until(() => handle.button(checkoutLabels.copyInvoice), {
      label: "minted Lightning invoice",
    });
    // The grid heading only renders while no method is selected.
    assert.ok(
      !handle.text().includes(checkoutLabels.wizardTitle),
      "the mint must not remount the wizard back to the method grid",
    );
  } finally {
    handle.unmount();
    await stack.close();
  }
});

test("a prepared snapshot mints on the Bitcoin click, as the element does", async () => {
  const stack = await createLifecycleStack();
  globalThis.fetch = stack.fetchStub;
  stack.addOrder("order-prepared", 2000);
  const { prepareCheckout } = await import("../packages/js/browser/src/headless.ts");
  const prepared = await prepareCheckout({
    prefix: "/openreceive",
    reference: "order-prepared",
    fetch: stack.fetchStub,
  });
  const handle = mount(React.createElement(Checkout, { checkout: prepared }));
  try {
    (await until(() => handle.button("Bitcoin"), { label: "method grid" })).click();
    await until(() => handle.button(checkoutLabels.copyInvoice), {
      label: "minted Lightning invoice",
    });
  } finally {
    handle.unmount();
    await stack.close();
  }
});

test("the order description survives the deferred Lightning mint", async () => {
  // The description arrives twice in two different shapes — beside the price on
  // /checkouts/prepare, and as a sibling of `checkout` on /checkouts — so the
  // mint is where a host that only read the first one loses it.
  const stack = await createLifecycleStack();
  globalThis.fetch = stack.fetchStub;
  stack.addOrder("order-mint-described", 2000, "2 kg Ataulfo mangoes");
  const handle = mount(React.createElement(Checkout, { reference: "order-mint-described" }));
  try {
    await until(() => handle.text().includes("2 kg Ataulfo mangoes"), {
      label: "description before the mint",
    });
    (await until(() => handle.button("Bitcoin"), { label: "method grid" })).click();
    await until(() => handle.button(checkoutLabels.copyInvoice), {
      label: "minted Lightning invoice",
    });
    assert.ok(
      handle.text().includes("2 kg Ataulfo mangoes"),
      "the description must survive the mint",
    );
  } finally {
    handle.unmount();
    await stack.close();
  }
});

test("a swap start failure is discarded when the payer leaves the focused flow", async () => {
  const stack = await createLifecycleStack();
  // Every start fails. The in-range quote runs BEFORE the first start, and the
  // failed start must never be auto-retried — recovery is the explicit retry button.
  let swapStartPosts = 0;
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.url, "http://harness.local");
    if (url.pathname === "/openreceive/swaps") {
      swapStartPosts += 1;
      // The engines' provider-outage answer, whose sentence is the payer's.
      return new Response(
        JSON.stringify({
          code: "INTERNAL",
          message: "The swap provider is temporarily unreachable. Please try again shortly.",
          retryable: true,
        }),
        { status: 503, headers: { "content-type": "application/json" } },
      );
    }
    return stack.fetchStub(input, init);
  };
  stack.addOrder("order-swap-error", 2000);
  const handle = mount(React.createElement(Checkout, { reference: "order-swap-error" }));
  try {
    const usdt = await until(() => handle.button("USDT"), { label: "USDT tile" });
    usdt.click();
    // `button` matches on startsWith: the USDT tile names the networks that coin
    // can arrive on, so a "contains Tron" match would find the tile itself.
    const tron = await until(() => handle.button("Tron"), { label: "Tron network" });
    tron.click();
    const cont = await until(() => handle.button(checkoutLabels.continue), {
      label: "continue button",
    });
    cont.click();
    await until(() => handle.text().includes("The swap provider is temporarily unreachable."), {
      label: "swap start failure",
    });
    assert.equal(
      stack.requests.filter((entry) => entry.path.endsWith("/swaps/quote")).length > 0,
      true,
      "the pay-in asset is quoted before the first swap start",
    );
    assert.equal(swapStartPosts, 1, "a failed swap start must not be auto-retried");

    const back = await until(() => handle.button(checkoutLabels.switchPaymentMethod), {
      label: "back breadcrumb",
    });
    back.click();
    await until(() => !handle.text().includes("The swap provider is temporarily unreachable."), {
      label: "failure cleared on leaving the focused flow",
    });
  } finally {
    handle.unmount();
    await stack.close();
  }
});

// The create-mode guards are double-POST guards, not tidiness. They live once,
// in @openreceive/browser/headless's checkout session, and these two tests are
// the React half of the pair in tests/element-lifecycle.test.mjs ("double-
// clicking Bitcoin mints exactly one Lightning invoice" / "double-clicking a
// swap asset starts exactly one swap"). React had NO guard on the mint at all
// before the flows were merged.
// React used to drop a failed Lightning mint on the floor: the payer stayed on
// the Bitcoin step with no invoice and no message. It shows what happened, in
// words for the payer, with a Try again that mints.
test("a failed Lightning mint shows payer words and a Try again that mints", async () => {
  const stack = await createLifecycleStack();
  stack.addOrder("order-mint-retry", 2000);
  let failMint = true;
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.url, "http://harness.local");
    if (failMint && url.pathname === "/openreceive/checkouts") {
      return new Response(
        JSON.stringify({
          code: "WALLET_UNAVAILABLE",
          message: "Configured NWC relays are unavailable.",
          retryable: true,
        }),
        { status: 503, headers: { "content-type": "application/json" } },
      );
    }
    return stack.fetchStub(input, init);
  };
  const handle = mount(React.createElement(Checkout, { reference: "order-mint-retry" }));
  try {
    (await until(() => handle.button("Bitcoin"), { label: "method grid" })).click();
    await until(() => handle.text().includes(checkoutLabels.paymentServiceUnavailable), {
      label: "mint failure",
    });
    assert.doesNotMatch(handle.text(), /NWC|relays/);
    failMint = false;
    (await until(() => handle.button(checkoutLabels.tryAgain), { label: "Try again" })).click();
    await until(() => handle.button(checkoutLabels.copyInvoice), { label: "minted invoice" });
    assert.doesNotMatch(handle.text(), new RegExp(checkoutLabels.paymentServiceUnavailable));
  } finally {
    handle.unmount();
  }
});

// Agent trials, 2026-11-08: the real handler's 403 for a session that does not
// own the order names the authorize hook, the session and the checkout routes.
// That is the developer's text; the payer reads where the order can be opened,
// and the developer gets the original through onError and one console warning.
test("a refused checkout shows the payer sentence, not the authorize-hook text", async () => {
  const stack = await createLifecycleStack({ authorize: () => false });
  stack.addOrder("order-not-yours", 2000);
  globalThis.fetch = stack.fetchStub;
  const errors = [];
  const logs = [];
  const handle = mount(
    React.createElement(Checkout, {
      reference: "order-not-yours",
      onError: (error) => errors.push(error),
      logger: (entry) => logs.push(entry),
    }),
  );
  try {
    await until(() => handle.text().includes("Could not start checkout."), {
      label: "the refused prepare",
    });
    assert.ok(handle.text().includes(checkoutLabels.paymentNotYours), handle.text());
    assert.doesNotMatch(handle.text(), /hook|session|route|FORBIDDEN|openreceive\.org/);

    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, "FORBIDDEN");
    assert.equal(errors[0].status, 403);
    assert.match(errors[0].message, /authorize hook denied it/);
    const reworded = logs.filter((entry) => entry.event === "checkout.error.reworded");
    assert.equal(reworded.length, 1);
    assert.equal(reworded[0].level, "warn");
    assert.equal(reworded[0].action, "checkout.prepare");
    assert.equal(reworded[0].error_code, "FORBIDDEN");
    assert.equal(reworded[0].status, 403);
    assert.equal(reworded[0].error_message, errors[0].message);
    assert.equal(reworded[0].payer_message, checkoutLabels.paymentNotYours);
  } finally {
    handle.unmount();
    await stack.close();
  }
});

test("a refused Lightning mint shows the payer sentence beside Try again", async () => {
  // Prepare passes and the mint is refused: the session's own failure path.
  const stack = await createLifecycleStack({
    authorize: ({ action }) => action !== "checkout.create",
  });
  stack.addOrder("order-mint-refused", 2000);
  globalThis.fetch = stack.fetchStub;
  const handle = mount(
    React.createElement(Checkout, { reference: "order-mint-refused", onError: () => {} }),
  );
  try {
    (await until(() => handle.button("Bitcoin"), { label: "method grid" })).click();
    await until(() => handle.text().includes(checkoutLabels.paymentNotYours), {
      label: "mint refusal",
    });
    assert.doesNotMatch(handle.text(), /hook|session|route|FORBIDDEN/);
    assert.ok(handle.button(checkoutLabels.tryAgain), "Try again beside the sentence");
  } finally {
    handle.unmount();
    await stack.close();
  }
});

test("a second Bitcoin selection during the mint does not POST a second checkout", async () => {
  const stack = await createLifecycleStack();
  stack.addOrder("order-double-mint", 2000);
  let mints = 0;
  let releaseMint = () => {};
  const heldMint = new Promise((resolve) => {
    releaseMint = resolve;
  });
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.url, "http://harness.local");
    if (url.pathname === "/openreceive/checkouts") {
      mints += 1;
      await heldMint;
    }
    return stack.fetchStub(input, init);
  };
  const handle = mount(React.createElement(Checkout, { reference: "order-double-mint" }));
  try {
    const bitcoin = await until(() => handle.button("Bitcoin"), { label: "method grid" });
    bitcoin.click();
    await until(() => mints === 1, { label: "first mint in flight" });
    const loading = await until(
      () =>
        [...handle.container.querySelectorAll('[role="status"]')].find((node) =>
          node.textContent.includes(checkoutLabels.preparingPayment),
        ),
      { label: "invoice loading status" },
    );
    assert.equal(loading.getAttribute("aria-live"), "polite");
    assert.equal(handle.button(checkoutLabels.copyInvoice), undefined);
    // React flushes a click synchronously, so the realistic double-mint is the
    // payer stepping back to the grid and choosing Bitcoin again while the first
    // POST /checkouts is still open. Unguarded, the second one went out and the
    // loser's 409 surfaced over a perfectly good invoice.
    const back = await until(() => handle.button(checkoutLabels.switchPaymentMethod), {
      label: "wizard breadcrumb",
    });
    back.click();
    const again = await until(() => handle.button("Bitcoin"), { label: "method grid again" });
    again.click();
    await flush();
    assert.equal(mints, 1, "a second Bitcoin selection must not POST a second checkout");

    releaseMint();
    await until(() => handle.button(checkoutLabels.copyInvoice), {
      label: "minted Lightning invoice",
    });
    assert.equal(mints, 1);
  } finally {
    releaseMint();
    handle.unmount();
    await stack.close();
  }
});

test("double-clicking Continue starts exactly one swap", async () => {
  const stack = await createLifecycleStack();
  stack.addOrder("order-swap-guard", 2000);
  let swapStarts = 0;
  let releaseStart = () => {};
  const heldStart = new Promise((resolve) => {
    releaseStart = resolve;
  });
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.url, "http://harness.local");
    if (url.pathname === "/openreceive/swaps") {
      swapStarts += 1;
      await heldStart;
    }
    return stack.fetchStub(input, init);
  };
  const handle = mount(React.createElement(Checkout, { reference: "order-swap-guard" }));
  try {
    (await until(() => handle.button("SOL"), { label: "SOL tile" })).click();
    const next = await until(() => handle.button(checkoutLabels.continue), {
      label: "Continue for SOL",
    });
    // React's first click replaces the whole method grid with the focused swap
    // flow, so the DOM half of the guard is that Continue is simply gone. The
    // state half — one start at a time, whatever the tree looks like — is the
    // session's, and the next test pins it directly.
    next.click();
    next.click();
    await until(() => swapStarts === 1, { label: "swap start in flight" });
    await flush();
    assert.equal(swapStarts, 1, "a second click must not POST a second swap start");
  } finally {
    releaseStart();
    handle.unmount();
    await stack.close();
  }
});

// The state half of the swap guard, and the reason React's hook must hold ONE
// session for the component's lifetime: a poll-driven re-render lands between
// the two starts, and a session rebuilt on that render would hand the second
// one a fresh (open) guard and POST /swaps twice.
test("the checkout session survives a re-render, so a second start is refused", async () => {
  let swapStarts = 0;
  let releaseStart = () => {};
  const heldStart = new Promise((resolve) => {
    releaseStart = resolve;
  });
  const fetchStub = async (input, _init) => {
    const url = new URL(typeof input === "string" ? input : input.url, "http://harness.local");
    // The session quotes before it starts; only the START is the held request
    // this guard is about.
    if (url.pathname.endsWith("/swaps/quote")) {
      return new Response(
        JSON.stringify({ quote: { pay_asset: "SOL_SOL", label: "SOL", available: true } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    swapStarts += 1;
    await heldStart;
    return new Response(
      JSON.stringify({ swap: { pay_in_asset: "SOL_SOL", deposit_address: "SoLDeposit" } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  const probe = {};
  function SwapProbe() {
    const [, bump] = React.useState(0);
    const startedRef = React.useRef(undefined);
    probe.session = useCheckoutSession({
      snapshot: () => undefined,
      reference: () => "order-probe",
      swap: {
        selection: {
          started: () => startedRef.current,
          setStarted: (invoice) => {
            startedRef.current = invoice;
          },
          dismissedInvoiceId: () => null,
          setDismissedInvoiceId: () => {},
          setSelectedAsset: () => {},
        },
        prefix: () => "http://harness.local/openreceive",
        fetch: () => fetchStub,
      },
      onError: () => {},
    });
    probe.rerender = () => bump((count) => count + 1);
    return null;
  }
  const handle = mount(React.createElement(SwapProbe));
  try {
    await until(() => probe.session !== undefined, { label: "mounted probe" });
    const first = probe.session.startSwap("SOL_SOL");
    await flush();
    assert.equal(swapStarts, 1);
    probe.rerender();
    await flush();
    const second = probe.session.startSwap("SOL_SOL");
    await flush();
    assert.equal(swapStarts, 1, "a second start while the first is in flight must not POST");
    releaseStart();
    await Promise.all([first, second]);
    assert.equal(swapStarts, 1);
  } finally {
    releaseStart();
    handle.unmount();
  }
});

// The two tests above are about a request still IN FLIGHT. These two are about
// one that already LANDED: `mintingLightning` / `startingSwapAsset` are back to
// their idle values, so the only thing between the payer's second selection and
// a second POST is the already-completed short-circuit — a different branch, on
// a different path, and the reason the in-flight pair could not catch it. Both
// have an element twin in tests/element-lifecycle.test.mjs.
test("Bitcoin selected again after the mint reuses the bolt11 instead of minting a second one", async () => {
  const stack = await createLifecycleStack();
  stack.addOrder("order-reuse-mint", 2000);
  let mints = 0;
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.url, "http://harness.local");
    if (url.pathname === "/openreceive/checkouts") mints += 1;
    return stack.fetchStub(input, init);
  };
  const renderedInvoices = [];
  const handle = mount(
    React.createElement(Checkout, {
      reference: "order-reuse-mint",
      components: {
        QRCode: ({ invoice }) => {
          renderedInvoices.push(invoice);
          return React.createElement("div", { "data-test-lightning-qr": invoice });
        },
      },
    }),
  );
  try {
    const bitcoin = await until(() => handle.button("Bitcoin"), { label: "method grid" });
    bitcoin.click();
    // Unlike the in-flight test, the mint is allowed to finish: the payer is
    // holding a payable bolt11 before they go anywhere.
    await until(() => handle.button(checkoutLabels.copyInvoice), {
      label: "minted Lightning invoice",
    });
    assert.equal(mints, 1);

    const back = await until(() => handle.button(checkoutLabels.switchPaymentMethod), {
      label: "wizard breadcrumb",
    });
    back.click();
    const again = await until(() => handle.button("Bitcoin"), { label: "method grid again" });
    await until(() => !handle.button(checkoutLabels.copyInvoice), { label: "invoice hidden" });
    assert.ok(handle.container.querySelector("[data-test-lightning-qr]") === null);
    assert.ok(handle.text().includes(checkoutLabels.wizardTitle));
    assert.ok(!handle.text().includes("Waiting for payment"));
    again.click();
    await flush();
    await flush();
    assert.equal(
      mints,
      1,
      "Bitcoin re-selected with a live bolt11 must not POST a second checkout",
    );
    // Reuse, not a silent no-op: the invoice is still on screen to pay.
    assert.notEqual(handle.button(checkoutLabels.copyInvoice), undefined);
    assert.ok(renderedInvoices.length >= 2);
    assert.ok(renderedInvoices[0]);
    assert.deepEqual([...new Set(renderedInvoices)], [renderedInvoices[0]]);
  } finally {
    handle.unmount();
    await stack.close();
  }
});

// The payer-facing half of the already-started swap guard: whatever the
// internals, an asset whose deposit address the payer is already holding must
// never cost a second POST /swaps — the second attempt would strand whatever
// was sent to the first address. Two things stand in the way here, and this
// test is the pin on the pair: React's wizard skips its auto-start effect for
// an asset it can already see an attempt for, and behind that the shared
// session short-circuits on the same fact. Disabling EITHER one alone still
// leaves one POST; disabling both makes this test fail with 2. The test below
// isolates the shared branch, which is the one that has to hold for the
// element too.
test("re-selecting a started swap asset re-opens its panel without a second start", async () => {
  const stack = await createLifecycleStack();
  stack.addOrder("order-swap-reselect", 2000);
  globalThis.fetch = stack.fetchStub;
  const swapStarts = () =>
    stack.requests.filter((entry) => entry.path.endsWith("/swaps") && entry.method === "POST")
      .length;
  const solDeposit = "So11111111111111111111111111111111111111112";
  const handle = mount(React.createElement(Checkout, { reference: "order-swap-reselect" }));
  try {
    await payWithCoin(handle, "SOL");
    await until(() => handle.container.innerHTML.includes(solDeposit), {
      label: "SOL deposit panel",
    });
    assert.equal(swapStarts(), 1);

    const back = await until(() => handle.button(checkoutLabels.switchPaymentMethod), {
      label: "back breadcrumb",
    });
    back.click();
    await payWithCoin(handle, "SOL");
    await until(() => handle.container.innerHTML.includes(solDeposit), {
      label: "deposit panel again",
    });
    await flush();
    await flush();
    assert.equal(
      swapStarts(),
      1,
      "an asset whose deposit instructions the payer already holds must not POST a second start",
    );
  } finally {
    handle.unmount();
    await stack.close();
  }
});

// The shared branch on its own, through React's host wiring. It matters here
// even though the wizard has a gate in front of it: it is the same branch the
// element depends on with nothing in front of it (tests/element-lifecycle.test.mjs,
// "re-selecting a started swap asset re-opens its panel without a second
// start"), and reaching it correctly from React is not free — `started()` and
// `dismissedInvoiceId()` are read back through `optionsRef` on every call, so
// a session holding the first render's accessors would answer with a stale
// `undefined` and POST again.
test("the session refuses a second start for an asset it already holds instructions for", async () => {
  let swapStarts = 0;
  const paymentHash = "f".repeat(64);
  const fetchStub = async (input, _init) => {
    const url = new URL(typeof input === "string" ? input : input.url, "http://harness.local");
    // The session quotes before it starts; only the START is counted here.
    if (url.pathname.endsWith("/swaps/quote")) {
      return new Response(
        JSON.stringify({ quote: { pay_asset: "SOL_SOL", label: "SOL", available: true } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    swapStarts += 1;
    return new Response(
      JSON.stringify({
        swap: {
          payment_hash: paymentHash,
          provider: "fixedfloat",
          pay_in_asset: "SOL_SOL",
          deposit_address: "So11111111111111111111111111111111111111112",
          deposit_amount: "1.50",
          provider_state: "awaiting_deposit",
          provider_expires_at: Math.floor(Date.now() / 1000) + 900,
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  const probe = {};
  function SwapProbe() {
    // useState, not a ref: this is the wizard's own shape, so the test also
    // covers the render React has to do before the session can see the attempt.
    const [started, setStarted] = React.useState(undefined);
    const [dismissed, setDismissed] = React.useState(null);
    const [selected, setSelected] = React.useState(null);
    probe.session = useCheckoutSession({
      snapshot: () => undefined,
      reference: () => "order-reselect",
      swap: {
        selection: {
          started: () => started,
          setStarted,
          dismissedInvoiceId: () => dismissed,
          setDismissedInvoiceId: setDismissed,
          setSelectedAsset: setSelected,
        },
        prefix: () => "http://harness.local/openreceive",
        fetch: () => fetchStub,
      },
      onError: () => {},
    });
    probe.selected = () => selected;
    probe.leaveFocus = () => setSelected(null);
    probe.dismiss = () => setDismissed(started?.invoice_id ?? null);
    return null;
  }
  const handle = mount(React.createElement(SwapProbe));
  try {
    await until(() => probe.session !== undefined, { label: "mounted probe" });
    await probe.session.startSwap("SOL_SOL");
    await flush();
    assert.equal(swapStarts, 1);
    assert.equal(probe.selected(), "SOL_SOL");

    // The payer left the focused flow and came back. Nothing is in flight, so
    // the in-flight guard is wide open; only the already-started branch is left.
    probe.leaveFocus();
    await flush();
    await probe.session.startSwap("SOL_SOL");
    await flush();
    assert.equal(swapStarts, 1, "an asset already holding instructions must not POST again");
    assert.equal(
      probe.selected(),
      "SOL_SOL",
      "the short-circuit re-selects the asset so the payer lands back on the address",
    );

    // Scoped, not blanket: once the payer dismisses that attempt (the deposit
    // panel's "back to Lightning"), the same asset may start a fresh one.
    probe.dismiss();
    await flush();
    await probe.session.startSwap("SOL_SOL");
    await flush();
    assert.equal(swapStarts, 2, "a dismissed attempt must not block a fresh start");
  } finally {
    handle.unmount();
  }
});

// PRICE FIRST. Starting a swap opens an order with the swap provider, and a
// provider account holds only so many unpaid orders at once. A tile that
// started the swap opened one for every coin a payer looked at. So a tile, and
// a network button, only select: the payer sees what the order costs in that
// coin, from a quote that opens nothing, and the swap starts on Continue.
// These run against the real handler and the testkit's swap provider, so
// "starts nothing" is the provider's own count of orders created. The
// element's twins are in tests/element-lifecycle.test.mjs under the same names.
const PAY_AMOUNTS = {
  USDT_TRON: "12.50",
  USDT_SOL: "12.60",
  USDT_ETH: "12.75",
  USDC_SOL: "12.70",
  USDC_ETH: "12.80",
  SOL_SOL: "0.04210000",
  ETH_ETH: "0.0031",
};
const quotesOf = (stack) => stack.requests.filter((entry) => entry.path.endsWith("/swaps/quote"));
const startsOf = (stack) => stack.requests.filter((entry) => entry.path.endsWith("/swaps"));
const SOL_DEPOSIT = "So11111111111111111111111111111111111111112";

test("a one-network coin tile asks for the amount, shows it, and starts nothing until Continue", async () => {
  const stack = await createLifecycleStack({ swapPayAmounts: PAY_AMOUNTS });
  stack.addOrder("order-price-first", 2000);
  globalThis.fetch = stack.fetchStub;
  const handle = mount(React.createElement(Checkout, { reference: "order-price-first" }));
  try {
    (await until(() => handle.button("SOL"), { label: "SOL tile" })).click();
    await until(() => handle.text().includes("≈ 0.0421 SOL"), { label: "the SOL amount" });
    assert.deepEqual(
      quotesOf(stack).map((entry) => entry.body),
      [{ reference: "order-price-first", pay_in_asset: "SOL_SOL" }],
      "the tile sends exactly one quote, for the coin it opened",
    );
    assert.equal(startsOf(stack).length, 0, "a tile click must not POST a swap start");
    assert.equal(stack.swapProvider.createCalls, 0, "and no order is opened with the provider");

    // One network is not a question: the review step is the amount and
    // Continue, with no network chooser to click past.
    assert.equal(handle.text().includes("Choose SOL network"), false);
    const tile = handle.button("SOL");
    assert.equal(tile.getAttribute("aria-pressed"), "true");
    assert.equal(tile.getAttribute("aria-expanded"), "true");
    assert.ok(handle.container.querySelector(`#${tile.getAttribute("aria-controls")}`));
    const line = [...handle.container.querySelectorAll('p[aria-live="polite"]')].find((node) =>
      node.textContent.includes("≈ 0.0421 SOL"),
    );
    assert.ok(line, "the amount is in a polite live region");
    const next = handle.button(checkoutLabels.continue);
    assert.equal(next.disabled, false);

    next.click();
    await until(() => handle.container.innerHTML.includes(SOL_DEPOSIT), {
      label: "SOL deposit panel",
    });
    assert.equal(startsOf(stack).length, 1, "Continue starts exactly one swap");
    assert.equal(stack.swapProvider.createCalls, 1);
  } finally {
    handle.unmount();
    await stack.close();
  }
});

test("choosing a network asks for that network's amount, and switching shows the other one", async () => {
  const stack = await createLifecycleStack({ swapPayAmounts: PAY_AMOUNTS });
  stack.addOrder("order-price-network", 2000);
  globalThis.fetch = stack.fetchStub;
  const handle = mount(React.createElement(Checkout, { reference: "order-price-network" }));
  const quoted = () => quotesOf(stack).map((entry) => entry.body.pay_in_asset);
  try {
    // The tile alone: a network is still owed, so there is nothing to quote
    // and nothing to continue with.
    (await until(() => handle.button("USDT"), { label: "USDT tile" })).click();
    await until(() => handle.button("Tron"), { label: "Tron network" });
    await flush();
    assert.deepEqual(quoted(), []);
    assert.equal(handle.text().includes("≈"), false);
    assert.equal(handle.button(checkoutLabels.continue).disabled, true);

    handle.button("Tron").click();
    await until(() => handle.text().includes("≈ 12.50 USDT · Tron"), { label: "the Tron amount" });
    assert.deepEqual(quoted(), ["USDT_TRON"]);
    assert.equal(handle.button(checkoutLabels.continue).disabled, false);

    handle.button("Ethereum").click();
    await until(() => handle.text().includes("≈ 12.75 USDT · Ethereum"), {
      label: "the Ethereum amount",
    });
    assert.equal(handle.text().includes("≈ 12.50 USDT"), false, "one amount: the chosen network's");
    assert.deepEqual(quoted(), ["USDT_TRON", "USDT_ETH"]);

    // A network carried over to the next coin is on review straight from the
    // tile, so its amount is asked for without another click.
    handle.button("USDC").click();
    await until(() => handle.text().includes("≈ 12.80 USDC · Ethereum"), {
      label: "the carried-over network's amount",
    });
    assert.deepEqual(quoted(), ["USDT_TRON", "USDT_ETH", "USDC_ETH"]);

    assert.equal(startsOf(stack).length, 0, "choosing a network must not start a swap");
    assert.equal(stack.swapProvider.createCalls, 0);
  } finally {
    handle.unmount();
    await stack.close();
  }
});

test("a failed quote is silent: no amount, no error, and Continue still starts the swap", async () => {
  const stack = await createLifecycleStack();
  stack.addOrder("order-quote-fails", 2000);
  // The picker's quote meets an outage; the one behind Continue is answered.
  let quotes = 0;
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.url, "http://harness.local");
    if (url.pathname === "/openreceive/swaps/quote") {
      quotes += 1;
      if (quotes === 1) {
        return new Response(
          JSON.stringify({
            code: "INTERNAL",
            message: "The swap provider is temporarily unreachable. Please try again shortly.",
            retryable: true,
          }),
          { status: 503, headers: { "content-type": "application/json" } },
        );
      }
    }
    return stack.fetchStub(input, init);
  };
  const errors = [];
  const logs = [];
  const handle = mount(
    React.createElement(Checkout, {
      reference: "order-quote-fails",
      onError: (error) => errors.push(error),
      logger: (entry) => logs.push(entry),
    }),
  );
  try {
    (await until(() => handle.button("SOL"), { label: "SOL tile" })).click();
    await until(() => logs.some((entry) => entry.event === "swap.quote.failed"), {
      label: "the quote failure in the log",
    });
    await flush();
    assert.equal(handle.text().includes("≈"), false, "no amount, and nothing in its place");
    assert.ok(handle.container.querySelector('[role="alert"]') === null, "the payer sees no error");
    assert.doesNotMatch(handle.text(), /unreachable|Try again|Could not/);
    assert.deepEqual(errors, [], "a failed quote is not a host error either");
    const failed = logs.filter((entry) => entry.event === "swap.quote.failed");
    assert.equal(failed.length, 1);
    assert.equal(failed[0].level, "warn");
    assert.equal(failed[0].pay_in_asset, "SOL_SOL");
    assert.equal(failed[0].status, 503);

    const next = handle.button(checkoutLabels.continue);
    assert.equal(next.disabled, false);
    assert.equal(stack.swapProvider.createCalls, 0);
    next.click();
    await until(() => handle.container.innerHTML.includes(SOL_DEPOSIT), {
      label: "SOL deposit panel",
    });
    assert.equal(stack.swapProvider.createCalls, 1);
  } finally {
    handle.unmount();
    await stack.close();
  }
});

test("a quote that says out of range disables Continue with the limit message", async () => {
  const { swapOptionLimitMessage } = await import("../packages/js/browser/src/headless.ts");
  const outOfRange = {
    available: false,
    unavailable_reason: "amount_too_small",
    unavailable_message: "This invoice is below the provider minimum.",
    minimum_invoice_amount_msats: 9_000_000,
  };
  const stack = await createLifecycleStack();
  stack.addOrder("order-quote-range", 2000);
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.url, "http://harness.local");
    if (url.pathname === "/openreceive/swaps/quote") {
      return Response.json({
        quote: { provider: "fixedfloat", pay_asset: "SOL_SOL", ...outOfRange },
      });
    }
    return stack.fetchStub(input, init);
  };
  const handle = mount(React.createElement(Checkout, { reference: "order-quote-range" }));
  try {
    (await until(() => handle.button("SOL"), { label: "SOL tile" })).click();
    // The same words a catalog entry out of range puts on a tile.
    const expected = swapOptionLimitMessage(
      { label: "SOL", ...outOfRange },
      { amount_msats: 2_000_000 },
    );
    assert.match(expected, /^Minimum amount /);
    const blocked = await until(() => handle.button(expected), {
      label: "Continue disabled by the quote",
    });
    assert.equal(blocked.disabled, true);
    assert.equal(blocked.getAttribute("aria-disabled"), "true");
    assert.equal(handle.button(checkoutLabels.continue), undefined);
    assert.equal(handle.text().includes("≈"), false);
    blocked.click();
    await flush();
    assert.equal(startsOf(stack).length, 0);
    assert.equal(stack.swapProvider.createCalls, 0);
  } finally {
    handle.unmount();
    await stack.close();
  }
});

test("looking at every coin and every network starts no swap", async () => {
  const stack = await createLifecycleStack({ swapPayAmounts: PAY_AMOUNTS });
  stack.addOrder("order-window-shopping", 2000);
  globalThis.fetch = stack.fetchStub;
  const handle = mount(React.createElement(Checkout, { reference: "order-window-shopping" }));
  try {
    await until(() => handle.button("ETH"), { label: "the coin tiles" });
    // Twice round, the way a payer comparing prices does it.
    for (const coin of ["USDT", "USDC", "SOL", "ETH", "USDT", "USDC", "SOL", "ETH"]) {
      handle.button(coin).click();
      await flush();
      for (const network of ["Tron", "Solana", "Ethereum"]) {
        handle.button(network)?.click();
        await flush();
      }
    }
    await until(() => handle.text().includes("≈ 0.0031 ETH"), { label: "the last amount" });
    await until(() => new Set(quotesOf(stack).map((entry) => entry.body.pay_in_asset)).size === 7, {
      label: "every coin and network priced",
    });
    assert.deepEqual(
      [...new Set(quotesOf(stack).map((entry) => entry.body.pay_in_asset))].sort(),
      Object.keys(PAY_AMOUNTS).sort(),
    );
    assert.equal(startsOf(stack).length, 0, "not one swap start was sent");
    assert.equal(stack.swapProvider.createCalls, 0, "and not one provider order was opened");
    assert.equal(handle.button(checkoutLabels.switchPaymentMethod), undefined, "still on the grid");
  } finally {
    handle.unmount();
    await stack.close();
  }
});

// The amount arrives a moment after the click. Continue must be the same
// button afterwards, in the same place: a payer who had already tabbed to it,
// or whose finger is on its way down, must not find it replaced.
test("the amount arriving does not take keyboard focus off Continue", async () => {
  const stack = await createLifecycleStack({ swapPayAmounts: PAY_AMOUNTS });
  stack.addOrder("order-quote-focus", 2000);
  let releaseQuote = () => {};
  const heldQuote = new Promise((resolve) => {
    releaseQuote = resolve;
  });
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.url, "http://harness.local");
    if (url.pathname === "/openreceive/swaps/quote") await heldQuote;
    return stack.fetchStub(input, init);
  };
  const handle = mount(React.createElement(Checkout, { reference: "order-quote-focus" }));
  try {
    (await until(() => handle.button("SOL"), { label: "SOL tile" })).click();
    const before = await until(() => handle.button(checkoutLabels.continue), {
      label: "Continue for SOL",
    });
    // While the quote is out: the amount line is busy, Continue is usable.
    assert.equal(before.disabled, false);
    assert.ok(handle.container.querySelector('p[aria-live="polite"][aria-busy="true"]'));
    before.focus();
    assert.ok(document.activeElement === before);

    releaseQuote();
    await until(() => handle.text().includes("≈ 0.0421 SOL"), { label: "the SOL amount" });
    assert.equal(handle.button(checkoutLabels.continue), before, "the same button, not a new one");
    assert.ok(document.activeElement === before);
    assert.ok(handle.container.querySelector('p[aria-busy="true"]') === null);
  } finally {
    releaseQuote();
    handle.unmount();
    await stack.close();
  }
});

// THE ONE CLICK THAT MUST NOT BE THERE. A swap attempt in `refund_required` is
// a payer whose deposit came up short: the refund form is the only screen that
// can claim that money back, and the wizard's "switch payment method"
// breadcrumb puts a method grid over it. The attempt is not dismissed by that
// click — the screen is reachable again by re-picking the coin — but it must
// not be offered as if it were the way forward.
//
// The element twin is in tests/elements.test.mjs. Mounted rather than
// server-rendered because it is the resume-adoption effect that puts the wizard
// on the attempt the snapshot already carries, with no click at all.
function swapSnapshot(providerState) {
  const swapInvoice = {
    invoice_id: "or_inv_refund_breadcrumb",
    rail: "swap",
    transaction_state: "pending",
    swap: {
      attempt_id: "or_swp_refund_breadcrumb",
      provider: "fixedfloat",
      pay_in_asset: "USDT_SOL",
      deposit_address: "SoLDeposit",
      deposit_amount: "15.01",
      provider_state: providerState,
      provider_expires_at: Math.floor(Date.now() / 1000) + 600,
    },
  };
  return {
    checkout_id: "or_chk_refund_breadcrumb",
    reference: "order-refund-breadcrumb",
    status: "open",
    amount_msats: 200000,
    invoices: [swapInvoice],
    payment_methods: [
      {
        pay_in_asset: "USDT_SOL",
        label: "USDT",
        network_label: "Solana",
        provider: "fixedfloat",
        available: true,
      },
    ],
  };
}

test("an expired saved swap keeps its recovery panel when the checkout mounts", async () => {
  const snapshot = swapSnapshot("awaiting_deposit");
  const saved = snapshot.invoices[0];
  saved.expires_at = Math.floor(Date.now() / 1000) - 1;
  saved.swap.provider_expires_at = saved.expires_at;
  snapshot.active = saved;
  const handle = mount(React.createElement(Checkout, { checkout: snapshot, polling: false }));
  try {
    await until(() => handle.text().includes("Payment window closed"), {
      label: "saved expired deposit recovery panel",
    });
    assert.ok(handle.container.querySelector('input[aria-label="Address"]') === null);
    assert.equal(handle.text().includes("Start over"), false);
    assert.equal(handle.text().includes("We are checking for an existing deposit"), true);
  } finally {
    handle.unmount();
  }
});

test("dismissing a quoted swap prevents its delayed response from reopening the panel", async () => {
  const snapshot = { ...swapSnapshot("awaiting_deposit"), invoices: [] };
  const requests = [];
  let resolveQuote;
  const pending = new Promise((resolve) => {
    resolveQuote = resolve;
  });
  const handle = mount(
    React.createElement(PaymentWizard, {
      checkout: snapshot,
      prefix: "/openreceive",
      fetch: async (url) => {
        requests.push(url);
        return pending;
      },
    }),
  );
  try {
    // Two quotes are held: the picker's, from the tile, and the one the start
    // behind Continue sends before it creates anything.
    await payWithCoin(handle, "USDT");
    await until(() => requests.length === 2);
    (await until(() => handle.button("Switch payment method"))).click();
    resolveQuote(Response.json({ quote: { pay_asset: "USDT_SOL", available: true } }));
    await flush();
    await flush();
    assert.equal(requests.length, 2, "a dismissed quote cannot proceed to create");
    assert.equal(handle.text().includes("Preparing payment address"), false);
    assert.equal(handle.text().includes("SoLDeposit"), false);
  } finally {
    handle.unmount();
  }
});

test("the wizard breadcrumb stands down while the swap attempt owes a refund", async () => {
  const handle = mount(
    React.createElement(PaymentWizard, { checkout: swapSnapshot("refund_required") }),
  );
  try {
    // The refund form is what the payer is looking at.
    await until(() => handle.text().includes("Refund needed"), { label: "refund screen" });
    assert.equal(
      handle.button(checkoutLabels.switchPaymentMethod),
      undefined,
      "switching method must not be offered over the screen that claims the deposit back",
    );
  } finally {
    handle.unmount();
  }
});

test("a refused refund review is shown under the field and reported once", async () => {
  // The wizard used to catch the failure itself, so the form never heard of
  // it: the button went back to "Review refund address" and nothing was said.
  const snapshot = swapSnapshot("refund_required");
  snapshot.invoices[0].payment_hash = "a".repeat(64);
  const errors = [];
  const requests = [];
  const handle = mount(
    React.createElement(PaymentWizard, {
      checkout: snapshot,
      prefix: "/openreceive",
      logger: false,
      onError: (error) => errors.push(error),
      fetch: async (url) => {
        requests.push(String(url));
        return Response.json(
          {
            code: "INTERNAL",
            message: "The swap provider is temporarily unreachable. Please try again shortly.",
            retryable: true,
          },
          { status: 503 },
        );
      },
    }),
  );
  try {
    const input = await until(
      () => handle.container.querySelector('input[name="refund_address"]'),
      {
        label: "refund address field",
      },
    );
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(
      input,
      "So11111111111111111111111111111111111111112",
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();
    input.form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    const alert = await until(() => handle.container.querySelector('form [role="alert"]'), {
      label: "refund error",
    });
    assert.equal(
      alert.textContent,
      "The swap provider is temporarily unreachable. Please try again shortly.",
    );
    await flush();
    assert.equal(requests.length, 1);
    assert.equal(errors.length, 1, "onError hears the failure once");
    assert.ok(handle.button(checkoutLabels.reviewRefundAddress), "the form can be sent again");
  } finally {
    handle.unmount();
  }
});

test("the wizard breadcrumb comes back once the refund is out of the payer's hands", async () => {
  // `refund_pending` and `refunded` are done with the deposit, so switching
  // method is how the payer buys after all.
  for (const providerState of ["refund_pending", "refunded", "awaiting_deposit"]) {
    const handle = mount(
      React.createElement(PaymentWizard, { checkout: swapSnapshot(providerState) }),
    );
    try {
      await until(() => handle.button(checkoutLabels.switchPaymentMethod) !== undefined, {
        label: `breadcrumb in ${providerState}`,
      });
    } finally {
      handle.unmount();
    }
  }
});

test("React reference and endpoint changes discard stale mint successes and failures", async () => {
  const mints = [],
    errors = [];
  let update;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url.endsWith("/prepare"))
      return Response.json({ reference: body.reference, amount_msats: 21000, payment_methods: [] });
    if (url.endsWith("/checkouts"))
      return new Promise((resolve, reject) =>
        mints.push({ resolve, reject, signal: init.signal, reference: body.reference }),
      );
    return Response.json({ status: "pending" });
  };
  function Harness() {
    const [identity, setIdentity] = React.useState({ reference: "A", prefix: "/one" });
    update = setIdentity;
    return React.createElement(Checkout, {
      ...identity,
      onError: (error) => errors.push(error),
      logger: false,
    });
  }
  const handle = mount(React.createElement(Harness));
  try {
    (await until(() => handle.button("Bitcoin"))).click();
    await until(() => mints.length === 1);
    update({ reference: "B", prefix: "/one" });
    (await until(() => handle.button("Bitcoin"))).click();
    await until(() => mints.length === 2);
    mints[0].resolve(
      Response.json({
        checkout: {
          reference: "A",
          payment_hash: "a".repeat(64),
          bolt11: "lnbc-obsolete-a",
          amount_msats: 21000,
          expires_at: Math.floor(Date.now() / 1000) + 900,
        },
      }),
    );
    await flush();
    await flush();
    assert.equal(mints[0].signal.aborted, true);
    assert.equal(handle.button(checkoutLabels.copyInvoice), undefined);
    assert.match(handle.text(), /Preparing payment/);
    update({ reference: "B", prefix: "/two" });
    await until(() => handle.button("Bitcoin"));
    mints[1].reject(new Error("obsolete failure"));
    await flush();
    await flush();
    assert.deepEqual(errors, []);
    assert.doesNotMatch(handle.text(), /obsolete/);
  } finally {
    handle.unmount();
  }
});

test("create-mode reopens a host-selected Lightning invoice on its own rail", async () => {
  const hash = "d".repeat(64);
  const calls = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith("/checkouts/prepare"))
      return Response.json({ reference: "return", amount_msats: 21000, payment_methods: [] });
    if (url.endsWith("/checkouts"))
      return Response.json({
        checkout: {
          reference: "return",
          payment_hash: hash,
          amount_msats: 21000,
          bolt11: "lnbc-return",
          expires_at: Math.floor(Date.now() / 1000) + 900,
        },
      });
    if (url.endsWith("/payments/check"))
      return Response.json({ payment_hash: hash, status: "pending" });
    throw new Error(`Unexpected request ${url}`);
  };
  const handle = mount(
    React.createElement(Checkout, {
      reference: "return",
      prefix: "/openreceive",
      resumePaymentHash: hash,
      resumePaymentRail: "lightning",
      polling: false,
    }),
  );
  try {
    await until(() => handle.text().includes("Switch payment method"), {
      label: "resumed Lightning panel",
    });
    assert(handle.text().includes("Copy"));
    assert.equal(calls.filter((url) => url.endsWith("/checkouts")).length, 1);
    assert(!calls.some((url) => url.endsWith("/swaps/status")));
  } finally {
    handle.unmount();
  }
});

test("a paid order reopened with the Lightning resume props shows the receipt", async () => {
  // The host rendered the resume props from a row that was still pending; by
  // the time the page prepares, the payment has landed. The server answers a
  // create for a paid order with 409, so none may be sent.
  const hash = "c".repeat(64);
  const calls = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith("/checkouts/prepare"))
      return Response.json({
        reference: "paid-return",
        amount_msats: 21000,
        payment_methods: [],
        paid: {
          payment_hash: hash,
          rail: "lightning",
          bolt11: "lnbc-paid-return",
          paid_at: Math.floor(Date.now() / 1000),
        },
      });
    if (url.endsWith("/checkouts"))
      return Response.json(
        { code: "CONFLICT", message: "This order is already paid." },
        { status: 409 },
      );
    if (url.endsWith("/payments/check"))
      return Response.json({ payment_hash: hash, status: "settled" });
    throw new Error(`Unexpected request ${url}`);
  };
  let settled = 0;
  const errors = [];
  const handle = mount(
    React.createElement(Checkout, {
      reference: "paid-return",
      prefix: "/openreceive",
      resumePaymentHash: hash,
      resumePaymentRail: "lightning",
      onSettled: () => {
        settled += 1;
      },
      onError: (error) => errors.push(error),
    }),
  );
  try {
    await until(() => handle.text().includes("Payment received"), { label: "receipt" });
    await until(() => settled > 0, { label: "onSettled" });
    await flush();
    assert.equal(calls.filter((url) => url.endsWith("/checkouts")).length, 0);
    assert.equal(settled, 1);
    assert.deepEqual(errors, []);
    assert.doesNotMatch(handle.text(), /Could not start checkout/);
  } finally {
    handle.unmount();
  }
});

test("a Lightning resume the server refuses opens the method grid, not an error", async () => {
  const hash = "c".repeat(64);
  const calls = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith("/checkouts/prepare"))
      return Response.json({ reference: "stale", amount_msats: 21000, payment_methods: [] });
    if (url.endsWith("/checkouts"))
      return Response.json(
        {
          code: "WALLET_UNAVAILABLE",
          message: "Configured NWC relays are unavailable.",
          retryable: true,
        },
        { status: 503 },
      );
    if (url.endsWith("/payments/check")) return Response.json({ status: "pending" });
    throw new Error(`Unexpected request ${url}`);
  };
  const errors = [];
  const handle = mount(
    React.createElement(Checkout, {
      reference: "stale",
      prefix: "/openreceive",
      resumePaymentHash: hash,
      resumePaymentRail: "lightning",
      polling: false,
      onError: (error) => errors.push(error),
    }),
  );
  try {
    await until(() => handle.text().includes(checkoutLabels.wizardTitle), { label: "method grid" });
    await flush();
    assert.equal(calls.filter((url) => url.endsWith("/checkouts")).length, 1);
    assert.deepEqual(errors, []);
    assert.doesNotMatch(handle.text(), /Could not/);
  } finally {
    handle.unmount();
  }
});

/**
 * An expired Lightning invoice, reopened through the resume props: the shortest
 * way to put a create-mode checkout on its "Invoice expired" screen. `ended`
 * swaps in another way for the invoice to be over: what the wallet says of it,
 * and how long its own clock still has.
 */
function expiredResumeStub(calls, ended = { status: "expired", expiresIn: -60 }) {
  const hash = "e".repeat(64);
  globalThis.fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith("/checkouts/prepare"))
      return Response.json({ reference: "late", amount_msats: 21000, payment_methods: [] });
    if (url.endsWith("/checkouts"))
      return Response.json({
        checkout: {
          reference: "late",
          payment_hash: hash,
          amount_msats: 21000,
          bolt11: "lnbc-late",
          expires_at: Math.floor(Date.now() / 1000) + ended.expiresIn,
        },
      });
    if (url.endsWith("/payments/check"))
      return Response.json({ payment_hash: hash, status: ended.status });
    throw new Error(`Unexpected request ${url}`);
  };
  return hash;
}

test("a host handing back the attempt it got from onState does not restart the checkout", async () => {
  // The refund docs tell a host to keep the swap's hash from onState and pass it
  // back as resumePaymentHash. It arrives right after the payer starts a swap;
  // as a prepare-effect dependency it sent the deposit screen back to
  // "Creating checkout..." and prepared the order a second time (found by the
  // browser suite's abandoned-request watch).
  const calls = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith("/checkouts/prepare"))
      return Response.json({ reference: "fed-back", amount_msats: 21000, payment_methods: [] });
    if (url.endsWith("/payments/check")) return Response.json({ status: "pending" });
    throw new Error(`Unexpected request ${url}`);
  };
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = (props) =>
    root.render(
      React.createElement(Checkout, {
        reference: "fed-back",
        prefix: "/openreceive",
        polling: false,
        ...props,
      }),
    );
  try {
    render({});
    await until(() => (container.textContent ?? "").includes(checkoutLabels.wizardTitle), {
      label: "method grid",
    });
    render({ resumePaymentHash: "e".repeat(64), resumePaymentRail: "swap" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(calls.filter((url) => url.endsWith("/checkouts/prepare")).length, 1);
    assert.ok(
      (container.textContent ?? "").includes(checkoutLabels.wizardTitle),
      "the checkout must stay where the payer is",
    );
  } finally {
    root.unmount();
    container.remove();
  }
});

test("Start over with no host handler prepares the same order again", async () => {
  // A payer who comes back to an expired QR must not be stuck: the button used
  // to call an optional `onStartOver` and do nothing without one, and no agent
  // direction told hosts to pass it.
  const calls = [];
  const hash = expiredResumeStub(calls);
  const handle = mount(
    React.createElement(Checkout, {
      reference: "late",
      prefix: "/openreceive",
      resumePaymentHash: hash,
      resumePaymentRail: "lightning",
    }),
  );
  try {
    const startOver = await until(() => handle.button(checkoutLabels.startOver), {
      label: "expired screen",
    });
    const before = calls.filter((url) => url.endsWith("/checkouts/prepare")).length;
    startOver.click();
    await until(() => handle.text().includes(checkoutLabels.wizardTitle), {
      label: "method grid after Start over",
    });
    assert.equal(calls.filter((url) => url.endsWith("/checkouts/prepare")).length, before + 1);
    // A fresh start: the expired attempt the payer walked away from is not reopened.
    assert.equal(calls.filter((url) => url.endsWith("/checkouts")).length, 1);
  } finally {
    handle.unmount();
  }
});

test("an invoice the wallet reports failed gets the expired screen and its Start over", async () => {
  // Fifteen minutes are left on the invoice, and it can never be paid. The
  // checkout used to stop asking and keep the QR code up, with no way on.
  const calls = [];
  const hash = expiredResumeStub(calls, { status: "failed", expiresIn: 900 });
  const handle = mount(
    React.createElement(Checkout, {
      reference: "late",
      prefix: "/openreceive",
      resumePaymentHash: hash,
      resumePaymentRail: "lightning",
    }),
  );
  try {
    const startOver = await until(() => handle.button(checkoutLabels.startOver), {
      label: "Start over on the failed invoice",
    });
    // The status card; the other polite region is the screen-reader announcer.
    const status = handle.container.querySelector('[role="status"]:not([aria-atomic])');
    assert.ok(status !== null);
    assert.equal(status.querySelector("strong").textContent, "Invoice no longer valid");
    assert.match(status.textContent, /Create a fresh invoice to keep going\./);
    assert.ok(status.querySelector('span[aria-hidden="true"]') === null, "no spinner");
    assert.ok(handle.container.querySelector("[data-openreceive-qr]") === null);
    assert.ok(handle.button(checkoutLabels.copyInvoice) === undefined);
    assert.doesNotMatch(handle.text(), /Waiting for payment|Bitcoin Lightning invoice/);
    assert.doesNotMatch(handle.text(), /Invoice expires in/);
    assert.doesNotMatch(handle.text(), /Switch payment method/, "one action, as on expiry");
    // The badge is the expired one; the attribute keeps the engine's word.
    const badge = handle.container.querySelector("[data-openreceive-state]");
    assert.equal(badge.getAttribute("data-openreceive-state"), "failed");
    assert.equal(badge.textContent, "Expired");

    const before = calls.filter((url) => url.endsWith("/checkouts/prepare")).length;
    startOver.click();
    await until(() => handle.text().includes(checkoutLabels.wizardTitle), {
      label: "method grid after Start over",
    });
    assert.equal(calls.filter((url) => url.endsWith("/checkouts/prepare")).length, before + 1);
    // A fresh start: the failed attempt is not reopened.
    assert.equal(calls.filter((url) => url.endsWith("/checkouts")).length, 1);
    assert.doesNotMatch(handle.text(), /Invoice no longer valid/);
  } finally {
    handle.unmount();
  }
});

test("a host onStartOver replaces the built-in restart", async () => {
  const calls = [];
  const hash = expiredResumeStub(calls);
  let hostCalls = 0;
  const handle = mount(
    React.createElement(Checkout, {
      reference: "late",
      prefix: "/openreceive",
      resumePaymentHash: hash,
      resumePaymentRail: "lightning",
      onStartOver: () => {
        hostCalls += 1;
      },
    }),
  );
  try {
    const startOver = await until(() => handle.button(checkoutLabels.startOver), {
      label: "expired screen",
    });
    const prepares = calls.filter((url) => url.endsWith("/checkouts/prepare")).length;
    startOver.click();
    await flush();
    assert.equal(hostCalls, 1);
    assert.equal(calls.filter((url) => url.endsWith("/checkouts/prepare")).length, prepares);
  } finally {
    handle.unmount();
  }
});

test("a snapshot checkout with no onStartOver shows no dead Start over button", () => {
  const expired = invoice({
    invoice_id: "or_inv_expired_snapshot",
    expires_at: Math.floor(Date.now() / 1000) - 1,
  });
  const bare = renderToStaticMarkup(
    React.createElement(Checkout, { checkout: expired, polling: false }),
  );
  assert.match(bare, /Invoice expired/);
  assert.doesNotMatch(bare, new RegExp(checkoutLabels.startOver));
  const handled = renderToStaticMarkup(
    React.createElement(Checkout, { checkout: expired, polling: false, onStartOver: () => {} }),
  );
  assert.match(handled, new RegExp(checkoutLabels.startOver));
});

test("a snapshot whose invoice the wallet reported failed is drawn like an expired one", () => {
  const failed = invoice({
    invoice_id: "or_inv_failed_snapshot",
    transaction_state: "failed",
    expires_at: Math.floor(Date.now() / 1000) + 900,
  });
  const bare = renderToStaticMarkup(
    React.createElement(Checkout, { checkout: failed, polling: false, paymentWizard: false }),
  );
  assert.match(bare, /Invoice no longer valid/);
  assert.doesNotMatch(bare, /Invoice expired|Waiting for payment|Invoice expires in/);
  assert.doesNotMatch(bare, /data-openreceive-qr|lnbc-test/, "the dead invoice is not offered");
  assert.doesNotMatch(bare, new RegExp(checkoutLabels.copyInvoice));
  // No handler, no dead button: the rule the expired screen has.
  assert.doesNotMatch(bare, new RegExp(checkoutLabels.startOver));
  const handled = renderToStaticMarkup(
    React.createElement(Checkout, {
      checkout: failed,
      polling: false,
      paymentWizard: false,
      onStartOver: () => {},
    }),
  );
  assert.match(handled, new RegExp(checkoutLabels.startOver));
});

test("<Checkout> reports a failed refund request to onError once", async () => {
  // The hook reports the failure and rethrows it so the form can show it; the
  // form reported the same error to the same onError.
  const snapshot = swapSnapshot("refund_required");
  snapshot.invoices[0].payment_hash = "a".repeat(64);
  snapshot.active = snapshot.invoices[0];
  const errors = [];
  const handle = mount(
    React.createElement(Checkout, {
      checkout: snapshot,
      prefix: "/openreceive",
      polling: false,
      logger: false,
      onError: (error) => errors.push(error),
      fetch: async () =>
        Response.json(
          { code: "INTERNAL", message: "unreachable", retryable: true },
          { status: 503 },
        ),
    }),
  );
  try {
    const input = await until(
      () => handle.container.querySelector('input[name="refund_address"]'),
      {
        label: "the refund form",
      },
    );
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(
      input,
      "So11111111111111111111111111111111111111112",
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();
    input.form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await until(() => handle.container.querySelector('form [role="alert"]'), {
      label: "the failure under the field",
    });
    await flush();
    assert.equal(errors.length, 1);
  } finally {
    handle.unmount();
  }
});

test("<Checkout> reports a refused copy to onError once", async () => {
  const errors = [];
  const execCommand = document.execCommand;
  document.execCommand = () => false;
  const clipboard = Object.getOwnPropertyDescriptor(globalThis.navigator, "clipboard");
  Object.defineProperty(globalThis.navigator, "clipboard", {
    configurable: true,
    value: { writeText: async () => Promise.reject(new Error("NotAllowedError")) },
  });
  const handle = mount(
    React.createElement(Checkout, {
      checkout: invoice({ invoice_id: "or_inv_copy_once" }),
      polling: false,
      logger: false,
      paymentWizard: false,
      onError: (error) => errors.push(error),
    }),
  );
  try {
    (
      await until(() => handle.button(checkoutLabels.copyInvoice), { label: "Copy invoice" })
    ).click();
    await until(() => handle.button(checkoutLabels.copyFailed), {
      label: "the refusal on the button",
    });
    await flush();
    assert.equal(errors.length, 1);
  } finally {
    handle.unmount();
    document.execCommand = execCommand;
    if (clipboard === undefined) delete globalThis.navigator.clipboard;
    else Object.defineProperty(globalThis.navigator, "clipboard", clipboard);
  }
});

test("useCheckout reports a failed reloadState to onError once", async () => {
  // The controller reports a failed status read; the hook's own catch reported
  // it again before rethrowing.
  const errors = [];
  let api;
  const handle = mount(
    React.createElement(CheckoutProvider, {
      checkout: invoice({ invoice_id: "or_inv_reload_once" }),
      logger: false,
      refreshStatus: async () => {
        throw new Error("down");
      },
      onError: (error) => errors.push(error),
      children: (checkout) => {
        api = checkout;
        return null;
      },
    }),
  );
  try {
    await until(() => errors.length > 0, { label: "the first status read failing" });
    await flush();
    const before = errors.length;
    await assert.rejects(api.reloadState(), /down/);
    await flush();
    assert.equal(errors.length - before, 1);
  } finally {
    handle.unmount();
  }
});

test('"Pay with Lightning instead" opens the Lightning invoice it made (React)', async () => {
  // The button dismissed the swap and minted an invoice, then left the payer
  // on the method list: the invoice it made was never shown.
  const stack = await createLifecycleStack();
  stack.addOrder("order-swap-to-lightning-react", 2000);
  globalThis.fetch = stack.fetchStub;
  const handle = mount(
    React.createElement(Checkout, { reference: "order-swap-to-lightning-react", polling: false }),
  );
  try {
    await payWithCoin(handle, "SOL");
    (
      await until(() => handle.button(checkoutLabels.payWithLightningInstead), {
        label: "Pay with Lightning instead",
      })
    ).click();
    await until(() => handle.button(checkoutLabels.copyInvoice), {
      label: "the Lightning invoice on screen",
    });
    assert.equal(
      stack.requests.filter((entry) => entry.path.endsWith("/checkouts")).length,
      1,
      "one invoice was minted",
    );
  } finally {
    handle.unmount();
    await stack.close();
  }
});

test('polling: false shows no "Loading currencies": no status read will bring the list', async () => {
  const handle = mount(
    React.createElement(Checkout, {
      checkout: invoice({ invoice_id: "or_inv_loader" }),
      polling: false,
      logger: false,
    }),
  );
  try {
    await until(() => handle.button("Bitcoin"), { label: "method grid" });
    await flush();
    assert.ok(!handle.text().includes(checkoutLabels.loadingCurrencies));
  } finally {
    handle.unmount();
  }
});

test('a polling checkout still shows "Loading currencies" until the list arrives', async () => {
  let answer;
  const handle = mount(
    React.createElement(Checkout, {
      checkout: invoice({ invoice_id: "or_inv_loader_polls" }),
      logger: false,
      refreshStatus: () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    }),
  );
  try {
    await until(() => handle.button("Bitcoin"), { label: "method grid" });
    await until(() => answer !== undefined, { label: "the status read" });
    assert.ok(handle.text().includes(checkoutLabels.loadingCurrencies));
  } finally {
    answer?.(null);
    handle.unmount();
  }
});

test("a refund under review comes back with its address in the field", async () => {
  // "Confirm refund to <address>" over an empty field: a payer who reloaded
  // mid-review had to type the address again before the button would confirm.
  // The element draws the reviewed address in the field; so does React now.
  const reviewed = "So11111111111111111111111111111111111111112";
  const snapshot = swapSnapshot("refund_required");
  snapshot.invoices[0].payment_hash = "a".repeat(64);
  snapshot.invoices[0].swap.refund_address = reviewed;
  snapshot.active = snapshot.invoices[0];
  const handle = mount(
    React.createElement(Checkout, { checkout: snapshot, polling: false, logger: false }),
  );
  try {
    const input = await until(
      () => handle.container.querySelector('input[name="refund_address"]'),
      {
        label: "the refund form",
      },
    );
    assert.equal(input.value, reviewed);
    assert.ok(handle.button(checkoutLabels.confirmRefund) !== undefined, "the button confirms");
  } finally {
    handle.unmount();
  }
});

// ---------------------------------------------------------------- refundOnly
//
// `<Checkout refundOnly>` sits on an order that takes no payment any more. It
// may ask `swaps/status` and nothing else, and it renders the swap's refund
// screens or nothing at all. The shops below answer no other route, so a
// prepare, a create or a payment check fails the test by itself.

const REFUND_ONLY_HASH = "9".repeat(64);
const SOL_REFUND_ADDRESS = "So11111111111111111111111111111111111111112";

function refundOnlySwap(providerState, overrides = {}) {
  return {
    payment_hash: REFUND_ONLY_HASH,
    provider: "fixedfloat",
    pay_in_asset: "SOL_SOL",
    deposit_address: "SoLDeposit",
    deposit_amount: "1.50",
    provider_state: providerState,
    // A late deposit: the payment window closed before the coins arrived.
    provider_expires_at: Math.floor(Date.now() / 1000) - 3600,
    checkout: { payment_hash: REFUND_ONLY_HASH, amount_msats: 5_000_000 },
    ...(providerState.startsWith("refund") ? { refund_reason: "late_deposit" } : {}),
    ...overrides,
  };
}

/** A shop that answers the routes given and records every request. */
function refundOnlyShop(routes) {
  const calls = [];
  const fetch = async (input, init) => {
    const path = new URL(String(input), "http://harness.local").pathname;
    const body = init?.body === undefined ? undefined : JSON.parse(init.body);
    calls.push({ path, body });
    const route = Object.keys(routes).find((suffix) => path.endsWith(suffix));
    if (route === undefined) throw new Error(`Unexpected request to ${path}`);
    const answer = await routes[route](body);
    return answer instanceof Response ? answer : Response.json(answer);
  };
  return { fetch, calls, count: (suffix) => calls.filter((c) => c.path.endsWith(suffix)).length };
}

function refundOnlyCheckout(shop, props = {}) {
  return React.createElement(Checkout, {
    refundOnly: true,
    reference: "order-closed",
    prefix: "/openreceive",
    resumePaymentHash: REFUND_ONLY_HASH,
    logger: false,
    fetch: shop.fetch,
    ...props,
  });
}

function typeRefundAddress(input, value) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

test("refundOnly: a refund that is owed shows its form and nothing else, from one request", async () => {
  const shop = refundOnlyShop({ "/swaps/status": () => refundOnlySwap("refund_required") });
  const reported = { settled: 0, state: 0, error: 0 };
  const handle = mount(
    refundOnlyCheckout(shop, {
      onSettled: () => {
        reported.settled += 1;
      },
      onState: () => {
        reported.state += 1;
      },
      onError: () => {
        reported.error += 1;
      },
    }),
  );
  try {
    assert.equal(handle.container.childElementCount, 0, "nothing while the request is out");
    await until(() => handle.container.querySelector('input[name="refund_address"]'), {
      label: "the refund form",
    });
    await flush();
    await flush();
    assert.deepEqual(
      shop.calls,
      [
        {
          path: "/openreceive/swaps/status",
          body: { reference: "order-closed", payment_hash: REFUND_ONLY_HASH },
        },
      ],
      "one request, to swaps/status, for the attempt the host named",
    );
    assert.match(handle.text(), /Refund needed/);
    assert.equal(handle.container.querySelectorAll('[role="alert"]').length, 1);
    const labels = handle
      .buttons()
      .map(
        (button) =>
          button.getAttribute("aria-label") ?? button.textContent.replace(/\s+/g, " ").trim(),
      );
    assert.deepEqual(
      labels,
      ["Copy", checkoutLabels.reviewRefundAddress],
      "the copy button beside this page's URL, the form's button, and no other",
    );
    for (const label of [
      checkoutLabels.payWithLightningInstead,
      checkoutLabels.switchPaymentMethod,
      checkoutLabels.startOver,
      checkoutLabels.continue,
    ]) {
      assert.equal(handle.button(label), undefined, `no "${label}" button`);
    }
    assert.equal(handle.container.querySelectorAll("svg[data-openreceive-qr], canvas").length, 0);
    assert.deepEqual(reported, { settled: 0, state: 0, error: 0 });
  } finally {
    handle.unmount();
  }
});

test("refundOnly: every state but a refund, and every failed first request, renders nothing", async () => {
  const answers = {
    "an unused swap that expired": () => refundOnlySwap("expired"),
    "a swap that completed": () => refundOnlySwap("completed"),
    "a swap still waiting for its deposit": () => refundOnlySwap("awaiting_deposit"),
    "an attempt the server does not know": () =>
      Response.json({ code: "NOT_FOUND", message: "No such attempt." }, { status: 404 }),
    "a visitor the shop turns away": () =>
      Response.json({ code: "FORBIDDEN", message: "Not yours." }, { status: 403 }),
    "a provider outage": () =>
      Response.json({ code: "INTERNAL", message: "unreachable", retryable: true }, { status: 503 }),
    "a network failure": () => {
      throw new TypeError("Failed to fetch");
    },
  };
  for (const [label, answer] of Object.entries(answers)) {
    const shop = refundOnlyShop({ "/swaps/status": answer });
    const reported = { settled: 0, state: 0, error: 0 };
    const handle = mount(
      refundOnlyCheckout(shop, {
        onSettled: () => {
          reported.settled += 1;
        },
        onState: () => {
          reported.state += 1;
        },
        onError: () => {
          reported.error += 1;
        },
      }),
    );
    try {
      await until(() => shop.calls.length === 1, { label: `the status request (${label})` });
      await flush();
      await flush();
      assert.equal(handle.container.innerHTML, "", `${label}: nothing is rendered`);
      assert.equal(shop.calls.length, 1, `${label}: no retry and no other request`);
      assert.deepEqual(reported, { settled: 0, state: 0, error: 0 }, `${label}: nothing reported`);
    } finally {
      handle.unmount();
    }
  }
});

test("refundOnly needs the order and the attempt, and takes no snapshot", () => {
  const render = (props) =>
    renderToStaticMarkup(React.createElement(Checkout, { refundOnly: true, ...props }));
  assert.throws(() => render({ reference: "order-closed" }), /refundOnly requires/);
  assert.throws(() => render({ resumePaymentHash: REFUND_ONLY_HASH }), /refundOnly requires/);
  assert.throws(
    () =>
      render({
        reference: "order-closed",
        resumePaymentHash: REFUND_ONLY_HASH,
        checkout: swapSnapshot("refund_required"),
      }),
    /refundOnly requires/,
  );
  // With both, the server render is empty: the answer is not in yet.
  assert.equal(render({ reference: "order-closed", resumePaymentHash: REFUND_ONLY_HASH }), "");
});

test("refundOnly: review then confirm posts the refund and ends on the pending screen", async () => {
  let providerState = "refund_required";
  const shop = refundOnlyShop({
    "/swaps/status": () => refundOnlySwap(providerState),
    "/swaps/refunds": (body) => {
      providerState = "refund_pending";
      return refundOnlySwap(providerState, { refund_address: body.refund_address });
    },
  });
  let settled = 0;
  const errors = [];
  const handle = mount(
    refundOnlyCheckout(shop, {
      onSettled: () => {
        settled += 1;
      },
      onError: (error) => errors.push(error),
    }),
  );
  try {
    const input = await until(
      () => handle.container.querySelector('input[name="refund_address"]'),
      { label: "the refund form" },
    );
    input.focus();
    typeRefundAddress(input, SOL_REFUND_ADDRESS);
    await flush();
    input.form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    const confirm = await until(() => handle.button(checkoutLabels.confirmRefund), {
      label: "the refund review",
    });
    assert.match(handle.text(), new RegExp(`Confirm refund to ${SOL_REFUND_ADDRESS}`));
    assert.equal(shop.count("/swaps/refunds"), 0, "a review sends no refund");
    await until(() => document.activeElement === confirm, { label: "focus on Confirm refund" });

    confirm.form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await until(() => /Refund pending/.test(handle.text()), { label: "the refund-pending screen" });
    assert.deepEqual(
      shop.calls.filter((call) => call.path.endsWith("/swaps/refunds")).map((call) => call.body),
      [
        {
          reference: "order-closed",
          payment_hash: REFUND_ONLY_HASH,
          refund_address: SOL_REFUND_ADDRESS,
        },
      ],
      "one refund, to the address the payer confirmed",
    );
    assert.ok(handle.container.querySelector('input[name="refund_address"]') === null);
    for (const label of [
      checkoutLabels.confirmRefund,
      checkoutLabels.reviewRefundAddress,
      checkoutLabels.payWithLightningInstead,
      // Drawn on this screen in a checkout; here there is no method to switch to.
      checkoutLabels.switchPaymentMethod,
      checkoutLabels.startOver,
    ]) {
      assert.equal(handle.button(label), undefined, `no "${label}" button is left`);
    }
    await until(
      () => handle.container.querySelector('[role="status"]')?.textContent === "Refund pending",
      { label: "the announcement" },
    );
    assert.ok(
      shop.calls.every(
        (call) => call.path.endsWith("/swaps/status") || call.path.endsWith("/swaps/refunds"),
      ),
      "and never a prepare, a create or a payment check",
    );
    assert.equal(settled, 0);
    assert.deepEqual(errors, []);
  } finally {
    handle.unmount();
  }
});

test("refundOnly: polls swaps/status alone, stops at refunded, and keeps its screen through an outage", async () => {
  const outage = () =>
    Response.json({ code: "INTERNAL", message: "unreachable", retryable: true }, { status: 503 });
  const answers = [
    () => refundOnlySwap("refund_pending", { refund_address: SOL_REFUND_ADDRESS }),
    outage,
    outage,
    outage,
    outage,
    () =>
      refundOnlySwap("refunded", { refund_address: SOL_REFUND_ADDRESS, refund_tx_id: "refundtx1" }),
  ];
  let asked = 0;
  const shop = refundOnlyShop({
    "/swaps/status": () => {
      const answer = answers[Math.min(asked, answers.length - 1)];
      asked += 1;
      return answer();
    },
  });
  let settled = 0;
  let states = 0;
  let errors = 0;
  const handle = mount(
    refundOnlyCheckout(shop, {
      pollIntervalMs: 10,
      onSettled: () => {
        settled += 1;
      },
      onState: () => {
        states += 1;
      },
      onError: () => {
        errors += 1;
      },
    }),
  );
  try {
    await until(() => /Refund pending/.test(handle.text()), { label: "the refund-pending screen" });
    await until(() => asked >= 4, { label: "polls during the outage", timeoutMs: 20_000 });
    assert.match(handle.text(), /Refund pending/, "the last screen stays up");
    assert.ok(errors > 0, "the host hears of the outage");
    await until(() => /Refunded/.test(handle.text()), {
      label: "the refunded screen",
      timeoutMs: 20_000,
    });
    const askedAtRefunded = asked;
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(asked, askedAtRefunded, "the poll stops at refunded");
    assert.ok(shop.calls.every((call) => call.path.endsWith("/swaps/status")));
    assert.equal(settled, 0);
    assert.equal(states, 0);
  } finally {
    handle.unmount();
  }
});

test("refundOnly: polls every 15 seconds unless the host sets a pace", async (t) => {
  const intervals = [];
  const realSetInterval = globalThis.setInterval;
  globalThis.setInterval = (callback, ms, ...rest) => {
    intervals.push(ms);
    return realSetInterval(callback, ms, ...rest);
  };
  t.after(() => {
    globalThis.setInterval = realSetInterval;
  });
  const shop = refundOnlyShop({ "/swaps/status": () => refundOnlySwap("refund_required") });
  const handle = mount(refundOnlyCheckout(shop));
  try {
    await until(() => handle.container.querySelector('input[name="refund_address"]'), {
      label: "the refund form",
    });
    await flush();
    assert.deepEqual(intervals, [15_000], "one timer: the status poll");
  } finally {
    handle.unmount();
  }
});

test("refundOnly: a swap the provider takes out of the refund states leaves the page", async () => {
  let providerState = "refund_required";
  const shop = refundOnlyShop({ "/swaps/status": () => refundOnlySwap(providerState) });
  const handle = mount(refundOnlyCheckout(shop, { pollIntervalMs: 10 }));
  try {
    await until(() => handle.container.querySelector('input[name="refund_address"]'), {
      label: "the refund form",
    });
    providerState = "attention";
    await until(() => handle.container.innerHTML === "", { label: "the checkout to leave" });
    const asked = shop.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(shop.calls.length, asked, "and it stops asking");
  } finally {
    handle.unmount();
  }
});

test("refundOnly: a parent re-render asks nothing; another attempt is a new request", async () => {
  const otherHash = "8".repeat(64);
  const shop = refundOnlyShop({
    "/swaps/status": (body) =>
      body.payment_hash === otherHash
        ? refundOnlySwap("refund_pending", { payment_hash: otherHash })
        : refundOnlySwap("refund_required"),
  });
  let setHash;
  let rerender;
  function Host() {
    const [hash, setHashState] = React.useState(REFUND_ONLY_HASH);
    const [, setTick] = React.useState(0);
    setHash = setHashState;
    rerender = () => setTick((tick) => tick + 1);
    // Inline callbacks on purpose: a new function identity on every render.
    return refundOnlyCheckout(shop, {
      resumePaymentHash: hash,
      fetch: (input, init) => shop.fetch(input, init),
      onError: () => undefined,
    });
  }
  const handle = mount(React.createElement(Host));
  try {
    await until(() => handle.container.querySelector('input[name="refund_address"]'), {
      label: "the refund form",
    });
    for (let turn = 0; turn < 5; turn += 1) {
      rerender();
      await flush();
    }
    assert.equal(shop.calls.length, 1, "re-renders start nothing");
    setHash(otherHash);
    await until(() => /Refund pending/.test(handle.text()), {
      label: "the other attempt's screen",
    });
    assert.deepEqual(
      shop.calls.map((call) => call.body.payment_hash),
      [REFUND_ONLY_HASH, otherHash],
    );
    assert.ok(handle.container.querySelector('input[name="refund_address"]') === null);
  } finally {
    handle.unmount();
  }
});

test("refundOnly: the refund screens name this page as the way back, with or without `resumable`", async () => {
  // The mode is rendered on the order's own page: that page is the address to
  // return to, and a host should not have to say so. Only a host that says
  // the page will NOT be there gets the "do not close this tab" wording.
  for (const [props, bookmark] of [
    [{}, true],
    [{ resumable: true }, true],
    [{ resumable: false }, false],
    // `syncUrl` does nothing in this mode, either way.
    [{ syncUrl: false }, true],
  ]) {
    const shop = refundOnlyShop({ "/swaps/status": () => refundOnlySwap("refund_required") });
    const handle = mount(refundOnlyCheckout(shop, props));
    try {
      await until(() => handle.container.querySelector('input[name="refund_address"]'), {
        label: "the refund form",
      });
      const text = handle.text();
      const said = JSON.stringify(props);
      assert.equal(text.includes(checkoutLabels.refundReturnWarning), bookmark, said);
      assert.equal(text.includes(checkoutLabels.refundNoReturnWarning), !bookmark, said);
      assert.equal(text.includes(checkoutLabels.refundReturnUrlLabel), bookmark, said);
    } finally {
      handle.unmount();
    }
  }
});
