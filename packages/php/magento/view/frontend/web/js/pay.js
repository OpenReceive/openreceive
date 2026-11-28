/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
// The order is invoiced when the checkout reports its payment settled: load
// the pay page again to show it paid. The event does not bubble; a capturing
// listener still sees it.
document.addEventListener(
  "openreceive-settled",
  function () {
    window.location.reload();
  },
  true,
);
