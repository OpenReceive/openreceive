#!/usr/bin/env node
// Builds dist/openreceive-shopware-<version>.zip, the Shopware 6 plugin as the
// Shopware Store and the administration's "Upload extension" take it: one
// top-level OpenReceivePayment/ folder (the plugin's technical name) holding
// composer.json with its version, src/ with the checkout's standalone script
// and stylesheet in src/Resources/public/checkout, the icon, and the English
// and German changelogs. The engine is not bundled: the plugin's
// executeComposerCommands() lets Shopware require openreceive/openreceive from
// Packagist when the plugin is installed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { root } from "../shared/root.mjs";
import { composerConstraint } from "./composer-release.mjs";
import { copyCheckoutAssets } from "./php-extension-bundle.mjs";

export const TECHNICAL_NAME = "OpenReceivePayment";
const SHIPPED = ["src", "LICENSE", "README.md", "CHANGELOG.md", "CHANGELOG_de-DE.md"];

/** The composer.json a merchant's shop receives: no monorepo paths, no dev tooling. */
export function storeComposerJson(manifest, version) {
  const {
    repositories: _repositories,
    "require-dev": _requireDev,
    "autoload-dev": _autoloadDev,
    scripts: _scripts,
    config: _config,
    "minimum-stability": _stability,
    "prefer-stable": _preferStable,
    ...shipped
  } = manifest;
  return {
    ...shipped,
    version,
    require: { ...manifest.require, "openreceive/openreceive": composerConstraint(version) },
  };
}

/** What in a changelog breaks the Store's rule of one entry per released version. */
export function changelogHasVersion(text, version) {
  return new RegExp(`^# ${version.replaceAll(".", "\\.")}$`, "m").test(text);
}

function build(version) {
  const source = path.join(root, "packages/php/shopware");
  const staging = path.join(root, "dist/shopware-build");
  const plugin = path.join(staging, TECHNICAL_NAME);
  const archive = path.join(root, `dist/openreceive-shopware-${version}.zip`);
  const manifest = JSON.parse(readFileSync(path.join(source, "composer.json"), "utf8"));
  assert.equal(manifest.version, version, "composer.json version must match the release.");
  const declared = readFileSync(path.join(source, "src/OpenReceive/Runtime.php"), "utf8").match(
    /const VERSION = '([^']+)'/,
  )?.[1];
  if (declared !== undefined) {
    assert.equal(declared, version, "Runtime::VERSION must match the release.");
  }
  for (const name of ["CHANGELOG.md", "CHANGELOG_de-DE.md"]) {
    assert(
      changelogHasVersion(readFileSync(path.join(source, name), "utf8"), version),
      `packages/php/shopware/${name} needs a "# ${version}" entry.`,
    );
  }
  assert(
    existsSync(path.join(source, "src/Resources/config/plugin.png")),
    "The Store needs src/Resources/config/plugin.png (112×112).",
  );

  rmSync(staging, { recursive: true, force: true });
  mkdirSync(plugin, { recursive: true });
  for (const name of SHIPPED) {
    cpSync(path.join(source, name), path.join(plugin, name), { recursive: true });
  }
  const checkout = path.join(plugin, "src/Resources/public/checkout");
  rmSync(checkout, { recursive: true, force: true });
  mkdirSync(checkout, { recursive: true });
  copyCheckoutAssets(checkout, version);
  writeFileSync(
    path.join(plugin, "composer.json"),
    `${JSON.stringify(storeComposerJson(manifest, version), null, 4)}\n`,
  );

  rmSync(archive, { force: true });
  execFileSync("zip", ["-qrX", archive, TECHNICAL_NAME], { cwd: staging, stdio: "inherit" });
  const entries = execFileSync("unzip", ["-Z1", archive], { encoding: "utf8" })
    .split("\n")
    .filter((entry) => entry !== "" && !entry.endsWith("/"));
  for (const required of [
    "composer.json",
    "src/OpenReceivePayment.php",
    "src/Resources/config/plugin.png",
    "src/Resources/public/checkout/openreceive-checkout.js",
    "src/Resources/public/checkout/openreceive-checkout.css",
    "CHANGELOG.md",
    "CHANGELOG_de-DE.md",
  ]) {
    assert(
      entries.includes(`${TECHNICAL_NAME}/${required}`),
      `The ZIP must hold ${TECHNICAL_NAME}/${required}.`,
    );
  }
  assert(
    entries.every((entry) => entry.startsWith(`${TECHNICAL_NAME}/`)),
    `Everything in the ZIP sits under ${TECHNICAL_NAME}/.`,
  );
  assert(
    !entries.some((entry) => /\/(tests|vendor|var)\/|\.phpunit|phpstan/.test(entry)),
    "The ZIP holds no tests, vendor or dev tooling.",
  );
  console.log(`Built ${path.relative(root, archive)} (${entries.length} files)`);
}

export function main(argv) {
  const command = argv[0] ?? "plan";
  const version = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
  if (command === "plan") {
    console.log(`Build Shopware plugin ${version}: dist/openreceive-shopware-${version}.zip`);
  } else if (command === "build") {
    build(version);
  } else {
    console.error(`Unknown command ${command}. Use plan or build.`);
    process.exit(2);
  }
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main(process.argv.slice(2));
}
