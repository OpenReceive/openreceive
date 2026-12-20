#!/usr/bin/env node
// Builds dist/openreceive-litecart-<version>.zip, the LiteCart module. Like
// every LiteCart add-on it holds only files of its own, laid out as they sit
// in the shop's root folder: the merchant unzips it there. The dependencies
// are prefixed with Strauss (OpenReceive\LiteCart\Vendor\…) inside
// ext/openreceive/vendor.phar, so they can never collide with another
// add-on's, and the checkout's standalone script ships in ext/openreceive/assets.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { root } from "../shared/root.mjs";
import { bundleDependencies, copyCheckoutAssets } from "./php-extension-bundle.mjs";

const version = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
const source = path.join(root, "packages/php/litecart");
const staging = path.join(root, "dist/litecart-build");
const shop = path.join(staging, "shop");
const own = path.join(shop, "ext/openreceive");
const archive = path.join(root, `dist/openreceive-litecart-${version}.zip`);
const PREFIX = "OpenReceive\\LiteCart\\Vendor\\";
const OWN_CODE = ["src"];
// The files LiteCart itself loads, by the name it gives each place.
const ENTRY_FILES = [
  "includes/modules/payment/pm_openreceive.inc.php",
  "includes/modules/jobs/job_openreceive.inc.php",
  "pages/openreceive.inc.php",
  "pages/ajax/openreceive_callback.inc.php",
  "ext/openreceive/boot.inc.php",
];
const command = process.argv[2] ?? "plan";

if (command === "plan") {
  console.log(`Build LiteCart module ${version}: ${archive}`);
} else if (command === "build") {
  const declared = (file, pattern) =>
    readFileSync(path.join(source, "public_html", file), "utf8").match(pattern)?.[1];
  assert.equal(
    declared("ext/openreceive/src/Runtime.php", /const VERSION = '([^']+)'/),
    version,
    "Runtime::VERSION must match the release.",
  );
  for (const file of ENTRY_FILES.filter((entry) => entry.includes("/modules/"))) {
    assert.equal(
      declared(file, /public \$version = '([^']+)'/),
      version,
      `${file}'s $version must match the release.`,
    );
  }

  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  cpSync(path.join(source, "public_html"), shop, { recursive: true });
  for (const name of ["README.md", "LICENSE"]) {
    cpSync(path.join(source, name), path.join(own, name));
  }
  mkdirSync(path.join(own, "assets"), { recursive: true });
  copyCheckoutAssets(path.join(own, "assets"), version);
  bundleDependencies({ source, staging, directory: own, prefix: PREFIX, ownCode: OWN_CODE });
  for (const file of [...ENTRY_FILES, "ext/openreceive/cli.php"]) {
    assert(
      !/(^use |\\)OpenReceive\\(?!LiteCart)/m.test(readFileSync(path.join(shop, file), "utf8")),
      `${file} must reach the engine only through src/.`,
    );
  }

  rmSync(archive, { force: true });
  execFileSync("zip", ["-qr", archive, "."], { cwd: shop, stdio: "inherit" });
  const entries = execFileSync("unzip", ["-Z1", archive], { encoding: "utf8" })
    .split("\n")
    .filter((entry) => entry !== "" && !entry.endsWith("/"));
  // Every file is the module's own, so unzipping never replaces one of LiteCart's.
  assert.deepEqual(
    entries.filter(
      (entry) => !/(^ext\/openreceive\/|\/(pm_|job_)?openreceive(_callback)?\.)/.test(entry),
    ),
    [],
    "The ZIP holds only files named after the module.",
  );
  const loosePhp = entries.filter(
    (entry) =>
      entry.endsWith(".php") &&
      !ENTRY_FILES.includes(entry) &&
      !/^ext\/openreceive\/((autoload|cli)\.php|src\/.+\.php)$/.test(entry),
  );
  assert.deepEqual(loosePhp, [], "Only the module's own PHP may sit outside vendor.phar.");
  for (const required of [
    ...ENTRY_FILES,
    "images/payment/openreceive.png",
    "ext/openreceive/cli.php",
    "ext/openreceive/vendor.phar",
    "ext/openreceive/src/.htaccess",
    "ext/openreceive/assets/openreceive-checkout.js",
  ]) {
    assert(entries.includes(required), `The ZIP must hold ${required}.`);
  }
  console.log(`Built ${archive}`);
} else {
  console.error(`Unknown command ${command}. Use plan or build.`);
  process.exit(2);
}
