// Turns the plugin's placeholders into pay buttons. A page's HTML is the same
// for every visitor, so what this visitor has paid for is asked for here, and
// the checkout is loaded only once somebody clicks.

/** The page's placeholders, by the page and the offer they belong to. */
const all = [...document.querySelectorAll("[data-openreceive-offer]")];
const of = (page, offer) =>
  all.filter(
    (box) =>
      box.dataset.openreceivePage === page && (!offer || box.dataset.openreceiveOffer === offer),
  );

async function ask(prefix, path, body) {
  const response = await fetch(prefix + path, {
    credentials: "same-origin",
    headers: body ? { "Content-Type": "application/json" } : {},
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
  });
  const answer = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(answer.message || `HTTP ${response.status}`);
  return answer;
}

function element(tag, className, text) {
  const made = document.createElement(tag);
  made.className = className;
  if (text) made.textContent = text;
  return made;
}

function say(box, text) {
  let note = box.querySelector(".openreceive-message");
  if (!note) {
    note = element("span", "openreceive-message");
    note.setAttribute("role", "status");
    box.append(note);
  }
  note.textContent = text;
}

/** Shows what a paid order opens, in every placeholder it belongs to. */
function open(page, paid) {
  of(page, paid.offer).forEach((box, index) => {
    const inside = [];
    if (paid.message) inside.push(element("span", "openreceive-message", paid.message));
    if (paid.kind === "file") {
      // A form, so the button looks like the page's others.
      const form = element("form", "openreceive-download");
      form.action = `${box.dataset.openreceivePrefix}/download`;
      const order = element("input", "");
      order.type = "hidden";
      order.name = "order";
      order.value = paid.reference;
      form.append(order, element("button", "openreceive-pay button", paid.download_label));
      inside.push(form);
    }
    if (paid.kind === "paywall") {
      const text = element("div", "openreceive-opened");
      // The site author's own text, made into HTML by Grav like the rest of the page.
      text.innerHTML = paid.html[index] ?? "";
      inside.push(text);
    }
    if (paid.token && index === 0) {
      const copy = element("button", "openreceive-link", paid.link_label);
      copy.type = "button";
      copy.addEventListener("click", async () => {
        const url = `${location.href.split("#")[0]}#openreceive=${paid.token}`;
        try {
          await navigator.clipboard.writeText(url);
          copy.textContent = paid.link_copied;
        } catch {
          // No clipboard (an old browser, or a page without HTTPS): show the link to copy by hand.
          copy.replaceWith(element("code", "openreceive-link", url));
        }
      });
      inside.push(copy);
    }
    box.classList.remove("openreceive-open");
    box.classList.add("openreceive-paid");
    box.replaceChildren(...inside);
  });
}

/** Asks what this visitor has paid for: everything on the page, or one order. */
async function refresh(page, reference) {
  const query = new URLSearchParams({ page, ...(reference ? { order: reference } : {}) });
  const { orders } = await ask(of(page)[0].dataset.openreceivePrefix, `/orders?${query}`);
  for (const paid of orders) open(page, paid);
  return orders.length > 0;
}

let checkout;
/** The checkout element and its styles, loaded once. */
function loadCheckout() {
  checkout ??= (async () => {
    const style = element("link", "");
    style.rel = "stylesheet";
    style.href = new URL("openreceive-checkout.css", import.meta.url).href;
    document.head.append(style);
    await import(new URL("openreceive-checkout.js", import.meta.url).href);
  })();
  // A failed load is tried again at the next click.
  checkout.catch(() => {
    checkout = undefined;
  });
  return checkout;
}

async function pay(box, button) {
  const { openreceiveOffer: offer, openreceivePage: page, openreceivePrefix: prefix } = box.dataset;
  button.disabled = true;
  box.querySelector(".openreceive-message")?.remove();
  try {
    const [order] = await Promise.all([ask(prefix, "/orders", { page, offer }), loadCheckout()]);
    if (order.paid) {
      open(page, order.paid);
      return;
    }
    const checkoutElement = document.createElement("openreceive-checkout");
    checkoutElement.setAttribute("reference", order.reference);
    checkoutElement.setAttribute("prefix", prefix);
    checkoutElement.setAttribute("resumable", "true");
    // An order this visitor left unpaid: the checkout takes up its last attempt.
    if (order.resume) {
      checkoutElement.setAttribute("resume-payment-hash", order.resume.payment_hash);
      checkoutElement.setAttribute("resume-payment-rail", order.resume.rail);
    }
    // Above it, an earlier swap of the order, in case it has a refund to give:
    // the element stays off the page unless it has. It never reports a payment.
    const refunds = (order.refundable ?? []).map((hash) => {
      const refund = document.createElement("openreceive-checkout");
      refund.setAttribute("refund-only", "");
      refund.setAttribute("reference", order.reference);
      refund.setAttribute("prefix", prefix);
      refund.setAttribute("resume-payment-hash", hash);
      return refund;
    });
    checkoutElement.addEventListener(
      "openreceive-settled",
      () => {
        // Two seconds to see that the payment arrived, then what it opens.
        setTimeout(
          () => refresh(page, order.reference).catch((error) => say(box, error.message)),
          2000,
        );
      },
      { once: true },
    );
    box.classList.add("openreceive-open");
    button.replaceWith(...refunds, checkoutElement);
  } catch (error) {
    button.disabled = false;
    say(box, error.message);
  }
}

for (const box of all) {
  const button = box.querySelector(".openreceive-pay");
  button?.addEventListener("click", () => pay(box, button));
}

/** A link from another device: #openreceive=<its order's token>. */
async function restore() {
  const token = new URLSearchParams(location.hash.slice(1)).get("openreceive");
  if (!token || all.length === 0) return;
  history.replaceState(history.state, "", location.pathname + location.search);
  try {
    await ask(all[0].dataset.openreceivePrefix, "/restore", { token });
  } catch (error) {
    say(all[0], error.message);
  }
}

await restore();
// A pay button can be paid again, so only downloads and paywalls open by themselves.
const pages = new Set(
  all
    .filter((box) => !box.classList.contains("openreceive-button"))
    .map((box) => box.dataset.openreceivePage),
);
for (const page of pages) {
  refresh(page).catch(() => {
    // The buttons stay, and a click says what is wrong.
  });
}
