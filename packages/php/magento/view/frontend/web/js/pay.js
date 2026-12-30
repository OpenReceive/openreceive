/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
// The order is invoiced when the checkout reports its payment settled.
// "Payment received" stays for two seconds, then the pay page loads again to
// show the order paid. The event does not bubble; a capturing listener still
// sees it. A refund screen of an earlier swap is not the order's payment.
document.addEventListener(
  "openreceive-settled",
  function (event) {
    if (event.target instanceof Element && event.target.hasAttribute("refund-only")) {
      return;
    }
    window.setTimeout(function () {
      window.location.reload();
    }, 2000);
  },
  true,
);
