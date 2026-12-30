// "Payment received" stays on screen for two seconds before the order's own
// page takes over. Left at once, it showed for a quarter of a second, and the
// customer saw a flicker where the confirmation should be.
const PAID_HOLD_MS = 2000;
for (const checkout of document.querySelectorAll("openreceive-checkout[data-thank-you]")) {
  // Checkout events are dispatched on the element and do not bubble.
  checkout.addEventListener("openreceive-settled", () => {
    window.setTimeout(() => window.location.assign(checkout.dataset.thankYou), PAID_HOLD_MS);
  });
}

// A swap screen shows one amount, the one to send. WooCommerce prints the
// order's total in its own order details above the checkout ("Total: $12.00"),
// and a payer who sends that number has not paid. It leaves the page while the
// payer's current attempt is a swap (the state's rail). That includes the
// method picker they go back to from a swap; it returns when they choose
// Lightning. The inline style is deliberate: a theme's own `display` rule on
// these list items would beat the `hidden` attribute.
// A refund screen of an earlier swap is not a payment in progress, so it leaves
// the total alone.
const ORDER_TOTAL = "ul.order_details li.total";
for (const checkout of document.querySelectorAll("openreceive-checkout:not([refund-only])")) {
  checkout.addEventListener("openreceive-state", (event) => {
    const swapOnScreen = event.detail?.state?.rail === "swap";
    for (const total of document.querySelectorAll(ORDER_TOTAL)) {
      total.style.display = swapOnScreen ? "none" : "";
    }
  });
}

// Refresh the authorized receipt on a later visit before its one-hour cookie expires.
const openedAt = Date.now();
window.addEventListener("focus", () => {
  if (Date.now() - openedAt > 45 * 60 * 1000) window.location.reload();
});
