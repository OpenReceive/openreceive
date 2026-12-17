/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
// The order is invoiced when the checkout reports its payment settled.
// "Payment received" stays for two seconds, then the pay page loads again to
// show the order paid. The event does not bubble; a capturing listener still
// sees it.
document.addEventListener(
  "openreceive-settled",
  function () {
    window.setTimeout(function () {
      window.location.reload();
    }, 2000);
  },
  true,
);
