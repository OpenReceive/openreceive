#!/usr/bin/env node
// Builds the FOSSBilling extension's two ZIPs from one staged module:
// - dist/openreceive-fossbilling-<version>.zip unzips into FOSSBilling's own
//   folder. It holds the OpenReceive module (modules/Openreceive: settings,
//   routes, console commands, cron hook, the engine) and the payment gateway
//   (library/Payment/Adapter/OpenReceive).
// - dist/openreceive-fossbilling-module-<version>.zip holds the module alone,
//   its files at the top: FOSSBilling's extension directory unpacks a module's
//   ZIP straight into modules/Openreceive. Activating the module writes the
//   gateway into library/Payment/Adapter/OpenReceive from its own copy.
// The two differ in one file, manifest.json: see fossbilling-manifest.mjs.
// The module's dependencies are prefixed with Strauss
// (OpenReceive\FOSSBilling\Vendor\…) inside its vendor.phar, so they can never
// collide with FOSSBilling's own packages or another extension's, and the
// checkout's standalone script ships inside it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { root } from "../shared/root.mjs";
import {
  assertDirectoryLimits,
  assertDirectoryManifest,
  manifestForFossbilling08,
} from "./fossbilling-manifest.mjs";
import { bundleDependencies, copyCheckoutAssets } from "./php-extension-bundle.mjs";

const version = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
const source = path.join(root, "packages/php/fossbilling");
const staging = path.join(root, "dist/fossbilling-build");
const tree = path.join(staging, "fossbilling");
const module = path.join(tree, "modules/Openreceive");
const gateway = path.join(tree, "library/Payment/Adapter/OpenReceive");
const archive = path.join(root, `dist/openreceive-fossbilling-${version}.zip`);
const moduleArchive = path.join(root, `dist/openreceive-fossbilling-module-${version}.zip`);
const PREFIX = "OpenReceive\\FOSSBilling\\Vendor\\";
const OWN_CODE = ["Support", "Commands", "Api", "Controller"];
const command = process.argv[2] ?? "plan";

if (command === "plan") {
  console.log(`Build FOSSBilling extension ${version}: ${archive} and ${moduleArchive}`);
} else if (command === "build") {
  const declared = readFileSync(
    path.join(source, "src/modules/Openreceive/Support/Runtime.php"),
    "utf8",
  ).match(/const VERSION = '([^']+)'/)?.[1];
  assert.equal(declared, version, "Runtime::VERSION must match the release.");
  const manifest = JSON.parse(
    readFileSync(path.join(source, "src/modules/Openreceive/manifest.json"), "utf8"),
  );
  assert.equal(manifest.version, version, "The module manifest's version must match the release.");
  assertDirectoryManifest(manifest);

  rmSync(staging, { recursive: true, force: true });
  mkdirSync(tree, { recursive: true });
  cpSync(path.join(source, "src"), tree, { recursive: true });
  for (const name of ["README.md", "LICENSE"]) {
    cpSync(path.join(source, name), path.join(module, name));
  }
  mkdirSync(path.join(module, "assets"));
  copyCheckoutAssets(path.join(module, "assets"), version);
  bundleDependencies({ source, staging, directory: module, prefix: PREFIX, ownCode: OWN_CODE });
  // FOSSBilling's extension directory shows the shipped composer.json's PHP
  // constraint as the module's compatibility. The engine runs on 8.2, but
  // FOSSBilling 0.8 itself refuses PHP before 8.3, which the guides state.
  const shippedManifest = path.join(module, "composer.json");
  const shipped = JSON.parse(readFileSync(shippedManifest, "utf8"));
  shipped.require.php = "^8.3";
  writeFileSync(shippedManifest, `${JSON.stringify(shipped, null, 2)}\n`);

  // The same files the module writes there when it is activated.
  mkdirSync(gateway, { recursive: true });
  cpSync(path.join(module, "Gateway/OpenReceive.php"), path.join(gateway, "OpenReceive.php"));
  cpSync(path.join(module, "icon.svg"), path.join(gateway, "logo.svg"));

  const ownPhp =
    /^((Service|autoload|activate)\.php|Gateway\/OpenReceive\.php|(Support|Commands|Api|Controller)\/.+\.php)$/;
  const writeManifest = (contents) =>
    writeFileSync(path.join(module, "manifest.json"), `${JSON.stringify(contents, null, 2)}\n`);
  writeManifest(manifestForFossbilling08(manifest));
  rmSync(archive, { force: true });
  execFileSync("zip", ["-qr", archive, "modules", "library"], { cwd: tree, stdio: "inherit" });
  const entries = zipEntries(archive);
  const stray = entries.filter(
    (entry) =>
      !entry.startsWith("modules/Openreceive/") &&
      ![
        "library/Payment/Adapter/OpenReceive/OpenReceive.php",
        "library/Payment/Adapter/OpenReceive/logo.svg",
      ].includes(entry),
  );
  assert.deepEqual(stray, [], "The ZIP may add files only to its own two folders.");
  const loosePhp = entries.filter(
    (entry) =>
      entry.endsWith(".php") &&
      !entry.startsWith("library/") &&
      !ownPhp.test(entry.slice("modules/Openreceive/".length)),
  );
  assert.deepEqual(loosePhp, [], "Only the extension's own PHP may sit outside vendor.phar.");
  console.log(`Built ${archive}`);

  writeManifest(manifest);
  rmSync(moduleArchive, { force: true });
  execFileSync("zip", ["-qr", moduleArchive, "."], { cwd: module, stdio: "inherit" });
  const moduleEntries = zipEntries(moduleArchive);
  assert.deepEqual(
    moduleEntries,
    entries
      .filter((entry) => entry.startsWith("modules/Openreceive/"))
      .map((entry) => entry.slice("modules/Openreceive/".length))
      .sort(),
    "The directory ZIP must hold exactly the module, its files at the top.",
  );
  assert(
    moduleEntries.includes("manifest.json"),
    "FOSSBilling finds the module by its manifest.json.",
  );
  const [, files, unpacked] = execFileSync("unzip", ["-Zt", moduleArchive], {
    encoding: "utf8",
  }).match(/^(\d+) files?, (\d+) bytes uncompressed/);
  assertDirectoryLimits({
    bytes: statSync(moduleArchive).size,
    entries: Number(files),
    unpacked: Number(unpacked),
  });
  console.log(`Built ${moduleArchive}`);
} else {
  console.error(`Unknown command ${command}. Use plan or build.`);
  process.exit(2);
}

/** The archive's files, sorted, without its directory entries. */
function zipEntries(file) {
  return execFileSync("unzip", ["-Z1", file], { encoding: "utf8" })
    .split("\n")
    .filter((entry) => entry !== "" && !entry.endsWith("/"))
    .sort();
}
