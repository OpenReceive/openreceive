import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { assertReleaseAssets, releaseArtifacts } from "../tools/release/github-artifacts.mjs";

test("general release requires every public platform, including matching WordPress, Paymenter, FOSSBilling, PrestaShop, thirty bees, LiteCart, HikaShop, Grav, Odoo, Magento, Shopware and nopCommerce ZIPs", () => {
  const names = releaseArtifacts("1.2.3", "1.2.3").map((file) => path.basename(file));
  assert.equal(names.length, 41);
  assert(names.includes("openreceive-nopcommerce-marketplace-1.2.3.zip"));
  assert(names.includes("openreceive-nopcommerce-1.2.3.zip"));
  assert(names.includes("openreceive-nopcommerce-4.90-1.2.3.zip"));
  assert.doesNotThrow(() => assertReleaseAssets("1.2.3", names, "1.2.3"));
  for (const omitted of names) {
    assert.throws(
      () =>
        assertReleaseAssets(
          "1.2.3",
          names.filter((name) => name !== omitted),
          "1.2.3",
        ),
      /Incomplete release/,
    );
  }
  assert.throws(
    () =>
      assertReleaseAssets(
        "1.2.3",
        names.filter((name) => !name.endsWith(".zip")).concat("openreceive-wordpress-1.2.2.zip"),
        "1.2.3",
      ),
    /wordpress-1.2.3.zip/,
  );
  assert.throws(
    () =>
      assertReleaseAssets(
        "1.2.3",
        names
          .filter((name) => !name.startsWith("openreceive-paymenter-"))
          .concat("openreceive-paymenter-1.2.2.zip"),
        "1.2.3",
      ),
    /paymenter-1.2.3.zip/,
  );
  assert.throws(
    () =>
      assertReleaseAssets(
        "1.2.3",
        names
          .filter((name) => !name.startsWith("openreceive-fossbilling-"))
          .concat("openreceive-fossbilling-1.2.2.zip"),
        "1.2.3",
      ),
    /fossbilling-1.2.3.zip/,
  );
  assert.throws(
    () =>
      assertReleaseAssets(
        "1.2.3",
        names
          .filter((name) => !name.startsWith("openreceive-fossbilling-module-"))
          .concat("openreceive-fossbilling-module-1.2.2.zip"),
        "1.2.3",
      ),
    /fossbilling-module-1.2.3.zip/,
  );
  assert.throws(
    () =>
      assertReleaseAssets(
        "1.2.3",
        names
          .filter((name) => !name.startsWith("openreceive-prestashop-"))
          .concat("openreceive-prestashop-1.2.2.zip"),
        "1.2.3",
      ),
    /prestashop-1.2.3.zip/,
  );
  assert.throws(
    () =>
      assertReleaseAssets(
        "1.2.3",
        names
          .filter((name) => !name.startsWith("openreceive-thirtybees-"))
          .concat("openreceive-thirtybees-1.2.2.zip"),
        "1.2.3",
      ),
    /thirtybees-1.2.3.zip/,
  );
  assert.throws(
    () =>
      assertReleaseAssets(
        "1.2.3",
        names
          .filter((name) => !name.startsWith("openreceive-litecart-"))
          .concat("openreceive-litecart-1.2.2.zip"),
        "1.2.3",
      ),
    /litecart-1.2.3.zip/,
  );
  assert.throws(
    () =>
      assertReleaseAssets(
        "1.2.3",
        names
          .filter((name) => !name.startsWith("openreceive-hikashop-"))
          .concat("openreceive-hikashop-1.2.2.zip"),
        "1.2.3",
      ),
    /hikashop-1.2.3.zip/,
  );
  assert.throws(
    () =>
      assertReleaseAssets(
        "1.2.3",
        names
          .filter((name) => !name.startsWith("openreceive-grav-"))
          .concat("openreceive-grav-1.2.2.zip"),
        "1.2.3",
      ),
    /grav-1.2.3.zip/,
  );
  assert.throws(
    () =>
      assertReleaseAssets(
        "1.2.3",
        names
          .filter((name) => !name.startsWith("openreceive-odoo-"))
          .concat("openreceive-odoo-1.2.2.zip"),
        "1.2.3",
      ),
    /odoo-1.2.3.zip/,
  );
  for (const [stale, expected] of [
    ["openreceive-nopcommerce-1.2.3.zip", /nopcommerce-1.2.3.zip/],
    ["openreceive-nopcommerce-4.90-1.2.3.zip", /nopcommerce-4.90-1.2.3.zip/],
  ]) {
    assert.throws(
      () =>
        assertReleaseAssets(
          "1.2.3",
          names.filter((name) => name !== stale).concat(stale.replace("1.2.3", "1.2.2")),
          "1.2.3",
        ),
      expected,
    );
  }
  assert(!names.some((name) => /btcpay|testkit/i.test(name)));
});
test("artifact filenames use each registry's prerelease version", () => {
  const files = releaseArtifacts("1.2.3-alpha.1", "1.2.3.pre.alpha.1");
  assert(files.some((file) => file.endsWith("openreceive-1.2.3.pre.alpha.1.gem")));
  assert(files.some((file) => file.endsWith("openreceive-1.2.3a1-py3-none-any.whl")));
  assert(files.some((file) => file.endsWith("openreceive-wordpress-1.2.3-alpha.1.zip")));
});
