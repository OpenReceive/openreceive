#!/usr/bin/env node
// Builds dist/openreceive-grav-<version>.zip, the Grav plugin: one top-level
// openreceive/ folder, which Grav's direct install (or unzipping into
// user/plugins/) expects. Its dependencies are prefixed with Strauss
// (OpenReceive\Grav\Vendor\…) as plain files in the plugin's vendor/, so they
// can never collide with Grav's own packages or another plugin's, and a
// reviewer of Grav's plugin directory can read every file. The checkout's
// standalone script ships in assets/. The same folder is what the plugin's own
// repository, which Grav's package manager downloads, holds at its root.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { root } from "../shared/root.mjs";
import { bundleDependencies, copyCheckoutAssets } from "./php-extension-bundle.mjs";

const version = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
const source = path.join(root, "packages/php/grav");
const staging = path.join(root, "dist/grav-build");
const plugin = path.join(staging, "openreceive");
const archive = path.join(root, `dist/openreceive-grav-${version}.zip`);
const PREFIX = "OpenReceive\\Grav\\Vendor\\";
const OWN_CODE = ["src"];
const command = process.argv[2] ?? "plan";

if (command === "plan") {
  console.log(`Build Grav plugin ${version}: ${archive}`);
} else if (command === "build") {
  const read = (file) => readFileSync(path.join(source, file), "utf8");
  assert.equal(
    read("openreceive/src/Runtime.php").match(/const VERSION = '([^']+)'/)?.[1],
    version,
    "Runtime::VERSION must match the release.",
  );
  assert.equal(
    read("openreceive/blueprints.yaml").match(/^version: (\S+)$/m)?.[1],
    version,
    "The blueprint's version must match the release.",
  );

  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  cpSync(path.join(source, "openreceive"), plugin, { recursive: true });
  for (const name of ["README.md", "CHANGELOG.md", "LICENSE"]) {
    cpSync(path.join(source, name), path.join(plugin, name));
  }
  copyCheckoutAssets(path.join(plugin, "assets"), version);
  bundleDependencies({
    source,
    staging,
    directory: plugin,
    prefix: PREFIX,
    ownCode: OWN_CODE,
    archive: "directory",
  });
  // It describes the bundled vendor/ for nobody on a Grav site.
  rmSync(path.join(plugin, "composer.json"));

  // The entry file and the console commands reach the engine only through src/.
  for (const file of [
    "openreceive.php",
    ...readdirSync(path.join(plugin, "cli")).map((name) => `cli/${name}`),
  ]) {
    assert(
      !/^use (OpenReceive|Nyholm|Brick|Psr)\\/m.test(
        readFileSync(path.join(plugin, file), "utf8"),
      ),
      `${file} must not import the engine or its dependencies directly.`,
    );
  }

  rmSync(archive, { force: true });
  execFileSync("zip", ["-qr", archive, "openreceive"], { cwd: staging, stdio: "inherit" });
  const entries = execFileSync("unzip", ["-Z1", archive], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  })
    .split("\n")
    .filter((entry) => entry !== "" && !entry.endsWith("/"));
  assert.deepEqual(
    entries.filter((entry) => !entry.startsWith("openreceive/")),
    [],
    "The ZIP holds one folder, openreceive/.",
  );
  const loosePhp = entries.filter(
    (entry) =>
      entry.endsWith(".php") &&
      !/^openreceive\/((openreceive|autoload)\.php|(cli|src|vendor)\/.+\.php)$/.test(entry),
  );
  assert.deepEqual(loosePhp, [], "Only the plugin's own PHP may sit outside vendor/.");
  for (const required of [
    "openreceive/openreceive.php",
    "openreceive/openreceive.yaml",
    "openreceive/blueprints.yaml",
    "openreceive/CHANGELOG.md",
    "openreceive/README.md",
    "openreceive/LICENSE",
    "openreceive/languages/en.yaml",
    "openreceive/vendor/autoload.php",
    "openreceive/assets/openreceive-grav.js",
    "openreceive/assets/openreceive-checkout.js",
    "openreceive/assets/openreceive-checkout.css",
  ]) {
    assert(entries.includes(required), `The ZIP must hold ${required}.`);
  }
  console.log(`Built ${archive}`);
} else {
  console.error(`Unknown command ${command}. Use plan or build.`);
  process.exit(2);
}
