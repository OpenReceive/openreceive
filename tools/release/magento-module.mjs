#!/usr/bin/env node
// Builds the two Composer packages of OpenReceive for Magento 2, each as a
// ZIP with composer.json at its root (what Adobe Commerce Marketplace takes
// and what a path or artifact repository installs):
//
// - dist/openreceive-magento2-module-<version>.zip, the Magento module
//   OpenReceive_Payment, with the checkout's standalone files in
//   view/frontend/web/checkout. It requires PHP, Magento and the engine.
// - dist/openreceive-magento2-engine-<version>.zip, a plain library: the
//   OpenReceive engine and its dependencies, every namespace prefixed with
//   Strauss (OpenReceive\Magento\Vendor\…).
//
// Why two: Magento 2.4 locks an older brick/math (and its own Guzzle and PSR
// packages), so the engine's dependencies cannot be plain requirements;
// Magento's bootstrap unregisters the phar:// wrapper, so a vendor.phar
// cannot load; and Magento's compiler and the Marketplace's coding standard
// both scan every .php file inside a module, which the engine's final
// classes and its dependencies' code would fail. A library package beside the
// module is never scanned by either.
//
// The staged package directories (dist/magento-build/module and
// dist/magento-build/engine) are what the module's Docker end-to-end run
// installs (packages/php/magento/tests/e2e/run.sh).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { root } from "../shared/root.mjs";
import { bundleDependencies, copyCheckoutAssets } from "./php-extension-bundle.mjs";

const version = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
const source = path.join(root, "packages/php/magento");
const staging = path.join(root, "dist/magento-build");
const modulePkg = path.join(staging, "module");
const enginePkg = path.join(staging, "engine");
const moduleZip = path.join(root, `dist/openreceive-magento2-module-${version}.zip`);
const engineZip = path.join(root, `dist/openreceive-magento2-engine-${version}.zip`);
const PREFIX = "OpenReceive\\Magento\\Vendor\\";
const ENGINE_NAME = "openreceive/magento2-engine";
// What a merchant's Magento install receives; tests and the dev tree stay behind.
const SHIPPED = [
  "Block",
  "Console",
  "Controller",
  "Cron",
  "Gateway",
  "Model",
  "Plugin",
  "Setup",
  "etc",
  "view",
  "registration.php",
  "README.md",
  "LICENSE",
];
const command = process.argv[2] ?? "plan";

/** Zips a package directory with composer.json at the root and returns its file list. */
function zip(directory, archive) {
  rmSync(archive, { force: true });
  execFileSync("zip", ["-qr", archive, "."], { cwd: directory, stdio: "inherit" });
  return execFileSync("unzip", ["-Z1", archive], { encoding: "utf8" })
    .split("\n")
    .filter((entry) => entry !== "" && !entry.endsWith("/"));
}

if (command === "plan") {
  console.log(`Build Magento module ${version}: ${moduleZip} and ${engineZip}`);
} else if (command === "build") {
  const declared = readFileSync(path.join(source, "Model/Runtime.php"), "utf8").match(
    /const VERSION = '([^']+)'/,
  )?.[1];
  assert.equal(declared, version, "Runtime::VERSION must match the release.");
  const dev = JSON.parse(readFileSync(path.join(source, "composer.json"), "utf8"));
  const support = { homepage: dev.homepage, support: dev.support };

  rmSync(staging, { recursive: true, force: true });

  // The engine: Strauss's prefixed tree as plain files, loaded by its own autoloader.
  mkdirSync(enginePkg, { recursive: true });
  writeFileSync(
    path.join(enginePkg, "autoload.php"),
    "<?php\n\n// The OpenReceive engine and its dependencies for Magento, every namespace\n// prefixed (OpenReceive\\Magento\\Vendor\\…) so none can collide with Magento's\n// own packages or another module's.\nrequire_once __DIR__ . '/vendor/autoload.php';\n",
  );
  bundleDependencies({
    source,
    staging: path.join(staging, "engine-staging"),
    directory: enginePkg,
    prefix: PREFIX,
    ownCode: [],
    archive: "directory",
  });
  cpSync(path.join(source, "LICENSE"), path.join(enginePkg, "LICENSE"));
  writeFileSync(
    path.join(enginePkg, "README.md"),
    `# OpenReceive engine for Magento\n\nThe OpenReceive PHP engine and its dependencies, every namespace prefixed\n(\`OpenReceive\\Magento\\Vendor\\…\`), for the Magento module\n[openreceive/magento2-module](https://openreceive.org/integrations/magento).\nInstall the module; Composer installs this package with it. Each bundled\npackage keeps its own license file in \`vendor/\`.\n`,
  );
  writeFileSync(
    path.join(enginePkg, "composer.json"),
    `${JSON.stringify(
      {
        name: ENGINE_NAME,
        description:
          "The OpenReceive PHP engine, prefixed for Magento: Bitcoin Lightning payments with your own wallet. Optional USDT, USDC, SOL and ETH swaps settle as BTC over Lightning.",
        type: "library",
        version,
        license: "MIT",
        ...support,
        require: {
          php: "^8.2",
          "ext-gmp": "*",
          "ext-json": "*",
          "ext-mbstring": "*",
          "ext-pdo": "*",
          "ext-sodium": "*",
        },
        autoload: { files: ["autoload.php"] },
      },
      null,
      2,
    )}\n`,
  );

  // The module: only its own code, which names the prefixed classes itself.
  mkdirSync(modulePkg, { recursive: true });
  for (const name of SHIPPED) {
    cpSync(path.join(source, name), path.join(modulePkg, name), { recursive: true });
  }
  mkdirSync(path.join(modulePkg, "view/frontend/web/checkout"), { recursive: true });
  copyCheckoutAssets(path.join(modulePkg, "view/frontend/web/checkout"), version);
  writeFileSync(
    path.join(modulePkg, "composer.json"),
    `${JSON.stringify(
      {
        name: dev.name,
        description: dev.description,
        type: "magento2-module",
        version,
        license: dev.license,
        ...support,
        require: {
          php: "~8.2.0 || ~8.3.0 || ~8.4.0 || ~8.5.0",
          // Each module's version in Magento 2.4.7 and later (the Marketplace
          // refuses a bare "*"); the -pN patch releases fall inside each range.
          "magento/framework": "^103.0.7",
          "magento/module-checkout": "^100.4.7",
          "magento/module-config": "^101.2.7",
          "magento/module-customer": "^103.0.7",
          "magento/module-payment": "^100.4.7",
          "magento/module-quote": "^101.2.7",
          "magento/module-sales": "^103.0.7",
          "magento/module-store": "^101.1.7",
          [ENGINE_NAME]: version,
        },
        autoload: {
          files: ["registration.php"],
          "psr-4": { "OpenReceive\\Payment\\": "" },
        },
      },
      null,
      2,
    )}\n`,
  );
  // The module's code reaches the engine only through the prefix.
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.name.endsWith(".php")) {
        assert(
          !/^use (OpenReceive\\(?!Payment\\|Magento\\Vendor\\)|Nyholm\\|Brick\\)/m.test(
            readFileSync(file, "utf8"),
          ),
          `${path.relative(modulePkg, file)} imports an unprefixed dependency.`,
        );
      }
    }
  };
  for (const name of SHIPPED) {
    if (statSync(path.join(modulePkg, name)).isDirectory()) visit(path.join(modulePkg, name));
  }

  // The Marketplace's composer.json validation refuses a Magento package
  // required as a bare "*" and a PHP range without the newest PHP Magento 2.4 runs on.
  const moduleRequire = JSON.parse(
    readFileSync(path.join(modulePkg, "composer.json"), "utf8"),
  ).require;
  for (const [name, constraint] of Object.entries(moduleRequire)) {
    assert(
      !(name.startsWith("magento/") && constraint.trim() === "*"),
      `${name} needs a version range, not "*", for the Marketplace.`,
    );
  }
  assert.match(moduleRequire.php, /~8\.5\.0/, "The module's PHP range must include 8.5.");

  const moduleEntries = zip(modulePkg, moduleZip);
  for (const required of [
    "composer.json",
    "registration.php",
    "etc/module.xml",
    "etc/db_schema.xml",
    "view/frontend/web/checkout/openreceive-checkout.js",
  ]) {
    assert(moduleEntries.includes(required), `The module ZIP must hold ${required}.`);
  }
  assert(
    !moduleEntries.some((entry) => /^(tests|vendor|vendor-prefixed)\/|\.phar$/.test(entry)),
    "The module ZIP holds no tests and no bundled code.",
  );
  const engineEntries = zip(enginePkg, engineZip);
  for (const required of [
    "composer.json",
    "autoload.php",
    "vendor/autoload.php",
    "vendor/openreceive/openreceive/src/Server/Engine.php",
  ]) {
    assert(engineEntries.includes(required), `The engine ZIP must hold ${required}.`);
  }
  console.log(`Built ${moduleZip}\nBuilt ${engineZip}`);
} else {
  console.error(`Unknown command ${command}. Use plan or build.`);
  process.exit(2);
}
