import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { changelogHasVersion, storeComposerJson } from "../tools/release/shopware-plugin.mjs";

test("the Store composer.json keeps the plugin metadata and drops the monorepo's dev setup", () => {
  const manifest = JSON.parse(
    readFileSync(new URL("../packages/php/shopware/composer.json", import.meta.url), "utf8"),
  );
  const shipped = storeComposerJson(manifest, "1.2.3");
  assert.equal(shipped.version, "1.2.3");
  assert.equal(shipped.type, "shopware-platform-plugin");
  assert.equal(shipped.require["openreceive/openreceive"], "~1.2.3");
  assert.equal(shipped.extra["shopware-plugin-class"], "OpenReceive\\Shopware\\OpenReceivePayment");
  assert.ok(shipped.extra.label["de-DE"]);
  for (const key of ["repositories", "require-dev", "autoload-dev", "scripts", "config"]) {
    assert.equal(shipped[key], undefined, key);
  }
});

test("a Store changelog needs an entry headed by the released version", () => {
  assert.equal(changelogHasVersion("# 1.2.3\n\n- First release\n", "1.2.3"), true);
  assert.equal(changelogHasVersion("# 1.2.30\n", "1.2.3"), false);
  assert.equal(changelogHasVersion("# 1x2x3\n", "1.2.3"), false);
});
