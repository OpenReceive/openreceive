import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  assertDirectoryLimits,
  assertDirectoryManifest,
  manifestForFossbilling08,
} from "../tools/release/fossbilling-manifest.mjs";

const manifest = JSON.parse(
  readFileSync(
    new URL("../packages/php/fossbilling/src/modules/Openreceive/manifest.json", import.meta.url),
    "utf8",
  ),
);

test("the FOSSBilling module's manifest is one the extension directory accepts", () => {
  assert.doesNotThrow(() => assertDirectoryManifest(manifest));
});

test("a manifest the extension directory would refuse fails the build", () => {
  const refused = [
    [{ ...manifest, icon_url: "icon.svg" }, /icon_url/],
    [{ ...manifest, author: "OpenReceive" }, /author/],
    [{ ...manifest, type: "mod" }, /type/],
    [{ ...manifest, requires: undefined }, /requires/],
    [{ ...manifest, requires: { fossbilling: ">=0.8.0", php: ">=8.3" } }, /requires\/fossbilling/],
    [manifestForFossbilling08(manifest), /manifest_version/],
  ];
  for (const [candidate, reason] of refused) {
    assert.throws(
      () => assertDirectoryManifest(JSON.parse(JSON.stringify(candidate))),
      (error) => /would refuse/.test(error.message) && reason.test(error.message),
    );
  }
});

test("the manifest for FOSSBilling 0.8 names the author and the icon as 0.8 reads them", () => {
  assert.deepEqual(manifestForFossbilling08(manifest), {
    id: "openreceive",
    type: "mod",
    name: "OpenReceive",
    description: manifest.description,
    icon_url: "icon.svg",
    homepage_url: "https://openreceive.org/integrations/fossbilling",
    author: "OpenReceive",
    author_url: "https://openreceive.org",
    license: "MIT",
    version: manifest.version,
    minimum_fossbilling_version: "0.8.0",
    requires: { fossbilling: ">=0.8.0 <0.9.0", php: ">=8.3" },
  });
});

test("a module ZIP over the extension directory's limits fails the build", () => {
  const archive = { bytes: 2_500_000, entries: 35, unpacked: 9_000_000 };
  assert.doesNotThrow(() => assertDirectoryLimits(archive));
  assert.throws(() => assertDirectoryLimits({ ...archive, bytes: 6_000_000 }), /bytes/);
  assert.throws(() => assertDirectoryLimits({ ...archive, entries: 501 }), /entries/);
  assert.throws(() => assertDirectoryLimits({ ...archive, unpacked: 17_000_000 }), /unpacked/);
});
