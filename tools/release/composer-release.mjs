#!/usr/bin/env node

// Composer/Packagist counterpart of gem-release.mjs and pypi-release.mjs.
//
// Packagist reads composer.json at the ROOT of a git repository and takes
// versions from its tags, so the monorepo cannot be registered directly. Each
// Composer package therefore has a read-only SPLIT repository on GitHub
// (`OpenReceive/openreceive-php` for `openreceive/openreceive`,
// `OpenReceive/openreceive-laravel` for `openreceive/laravel`) that Packagist watches, and
// this script fills them:
//
//   plan     read-only: versions, constraints, remotes, what build would do
//   build    one branch per package under .release/composer/<version>/ (and
//            refs/heads/release/composer/<pkg>/<version>): `git subtree split`
//            of the package directory, then — for a package that names a
//            sibling through a `path` repository (the Laravel adapter) — one
//            commit on top that strips the path repository and pins the
//            sibling to the lockstep constraint (`~X.Y.Z`). Packagist must never
//            see a path repository, and the monorepo composer.json keeps it so
//            `composer install` in the checkout resolves the unpublished
//            sibling. `--snapshot` builds the same tree from the WORKING TREE
//            instead of history (for a dry run before the package is committed,
//            or a machine without git-subtree).
//   publish  push each branch to its split repository's default branch and
//            the commit as tag v<version>, then poll packagist.org until the
//            version appears. Pushes are forced: every release's split is a
//            fresh rewrite of the same history plus the fix-up commit, so a
//            fast-forward is not the normal case. Nobody commits to the split
//            repositories by hand.
//
// The version source of truth stays the root package.json: `release:prepare`
// writes OpenReceive\Version::VERSION (src/Version.php) and the Laravel
// package's constraint on the engine; `check:release` compares both. Neither
// composer.json carries a `version` field — Packagist versions from tags.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PHP_ENGINE_DIR = path.join("packages", "php", "openreceive");
export const PHP_VERSION_FILE = path.join(PHP_ENGINE_DIR, "src", "Version.php");
export const LARAVEL_DIR = path.join("packages", "php", "laravel");
export const LARAVEL_COMPOSER_JSON = path.join(LARAVEL_DIR, "composer.json");
export const SYMFONY_DIR = path.join("packages", "php", "symfony");
export const SYMFONY_COMPOSER_JSON = path.join(SYMFONY_DIR, "composer.json");
export const SYLIUS_DIR = path.join("packages", "php", "sylius");
export const SYLIUS_COMPOSER_JSON = path.join(SYLIUS_DIR, "composer.json");
export const SHOPWARE_DIR = path.join("packages", "php", "shopware");
export const SHOPWARE_COMPOSER_JSON = path.join(SHOPWARE_DIR, "composer.json");
/** The framework adapters whose OpenReceive constraints follow the workspace version. */
export const ADAPTER_DIRS = [LARAVEL_DIR, SYMFONY_DIR, SYLIUS_DIR, SHOPWARE_DIR];
/** The OpenReceive packages an adapter may require; each pin moves with the release. */
export const ADAPTER_SIBLINGS = ["openreceive/openreceive", "openreceive/symfony-bundle"];
/** The standalone checkout build (npm run build:standalone) a split may carry. */
export const STANDALONE_DIR = path.join("packages", "js", "elements", "dist", "standalone");

/**
 * Every Composer package and the split repository it publishes through.
 * `lockstep` names the siblings whose constraint follows the workspace version.
 */
export const COMPOSER_PACKAGES = [
  {
    name: "openreceive/openreceive",
    short: "openreceive",
    dir: PHP_ENGINE_DIR,
    splitRepo: "OpenReceive/openreceive-php",
    remote: "composer-openreceive",
    lockstep: [],
  },
  {
    name: "openreceive/laravel",
    short: "laravel",
    dir: LARAVEL_DIR,
    splitRepo: "OpenReceive/openreceive-laravel",
    remote: "composer-laravel",
    lockstep: ["openreceive/openreceive"],
  },
  {
    name: "openreceive/symfony-bundle",
    short: "symfony",
    dir: SYMFONY_DIR,
    splitRepo: "OpenReceive/openreceive-symfony",
    remote: "composer-symfony",
    lockstep: ["openreceive/openreceive"],
  },
  {
    name: "openreceive/sylius-plugin",
    short: "sylius",
    dir: SYLIUS_DIR,
    splitRepo: "OpenReceive/openreceive-sylius",
    remote: "composer-sylius",
    lockstep: ["openreceive/symfony-bundle"],
    // `assets:install` publishes a bundle's public/ folder; the checkout's
    // script and stylesheet are a build output, so the split adds them.
    assets: {
      "public/openreceive-checkout.js": path.join(STANDALONE_DIR, "openreceive-checkout.js"),
      "public/openreceive-checkout.css": path.join(STANDALONE_DIR, "openreceive-checkout.css"),
    },
  },
  {
    name: "openreceive/shopware-plugin",
    short: "shopware",
    dir: SHOPWARE_DIR,
    splitRepo: "OpenReceive/openreceive-shopware",
    remote: "composer-shopware",
    lockstep: ["openreceive/openreceive"],
    // Shopware's assets:install copies src/Resources/public into public/bundles.
    assets: {
      "src/Resources/public/checkout/openreceive-checkout.js": path.join(
        STANDALONE_DIR,
        "openreceive-checkout.js",
      ),
      "src/Resources/public/checkout/openreceive-checkout.css": path.join(
        STANDALONE_DIR,
        "openreceive-checkout.css",
      ),
      "src/Resources/public/checkout/MANIFEST.json": path.join(STANDALONE_DIR, "MANIFEST.json"),
    },
  },
];

const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** The lockstep constraint: `~X.Y.Z` (Packagist convention; an exact `=` pin is unusual there). */
export function composerConstraint(version) {
  assert(SEMVER_PATTERN.test(version), `not a semver version: ${version}`);
  return `~${version}`;
}

/**
 * Composer's normalized form of a workspace version — what Packagist reports
 * as `version_normalized`: `0.4.3` → `0.4.3.0`, `0.5.0-alpha.1` → `0.5.0.0-alpha1`.
 */
export function composerNormalizedVersion(version) {
  const match = SEMVER_PATTERN.exec(version);
  assert(match, `not a semver version: ${version}`);
  const [, major, minor, patch, prerelease] = match;
  const core = `${major}.${minor}.${patch}.0`;
  if (prerelease === undefined) return core;
  const [label, number = ""] = prerelease.split(".");
  return `${core}-${label.toLowerCase()}${number}`;
}

export function readPhpVersion(root) {
  const file = path.join(root, PHP_VERSION_FILE);
  if (!existsSync(file)) return undefined;
  return readFileSync(file, "utf8").match(/VERSION = '([^']+)'/)?.[1];
}

export function readLaravelConstraint(root) {
  return readAdapterConstraint(root, LARAVEL_DIR);
}

function readAdapterConstraint(root, dir) {
  const file = path.join(root, dir, "composer.json");
  if (!existsSync(file)) return undefined;
  return JSON.parse(readFileSync(file, "utf8")).require?.["openreceive/openreceive"];
}

/** Each OpenReceive pin of each framework adapter in this checkout. */
export function readAdapterConstraints(root) {
  return ADAPTER_DIRS.filter((dir) => existsSync(path.join(root, dir, "composer.json"))).flatMap(
    (dir) => {
      const require =
        JSON.parse(readFileSync(path.join(root, dir, "composer.json"), "utf8")).require ?? {};
      return ADAPTER_SIBLINGS.filter((name) => require[name] !== undefined).map((name) => ({
        file: `${path.join(dir, "composer.json")} (${name})`,
        constraint: require[name],
      }));
    },
  );
}

/** `release:prepare` hook: Version.php and each framework adapter's engine constraint; returns the changed paths. */
export function updatePhpVersions(root, targetVersion) {
  const changed = [];
  const versionFile = path.join(root, PHP_VERSION_FILE);
  if (existsSync(versionFile)) {
    const source = readFileSync(versionFile, "utf8");
    const updated = source.replace(/VERSION = '[^']+'/, `VERSION = '${targetVersion}'`);
    if (updated !== source) {
      writeFileSync(versionFile, updated);
      changed.push(PHP_VERSION_FILE);
    }
  }
  for (const adapterDir of ADAPTER_DIRS) {
    const adapterFile = path.join(root, adapterDir, "composer.json");
    if (existsSync(adapterFile)) {
      const source = readFileSync(adapterFile, "utf8");
      const manifest = JSON.parse(source);
      const siblings = ADAPTER_SIBLINGS.filter((name) => manifest.require?.[name] !== undefined);
      // Shopware reads a path-installed plugin's version from composer.json
      // (the split drops the field: Packagist versions from tags).
      if (manifest.version !== undefined) manifest.version = targetVersion;
      if (siblings.length > 0) {
        for (const name of siblings) {
          manifest.require[name] = composerConstraint(targetVersion);
        }
        // The monorepo path repositories declare each sibling's version
        // explicitly (a path package has no tag to read it from); they must
        // move with the constraint or `composer validate` rejects the lock.
        for (const repo of manifest.repositories ?? []) {
          const versions = repo?.options?.versions;
          for (const name of ADAPTER_SIBLINGS) {
            if (versions?.[name] !== undefined) {
              versions[name] = targetVersion;
            }
          }
        }
        // biome formats this file with the rest of the repo (short arrays stay
        // on one line), so write it and let biome settle the layout.
        const updated = `${JSON.stringify(manifest, null, 2)}\n`;
        if (updated !== source) {
          writeFileSync(adapterFile, updated);
          execFileSync(
            "npx",
            ["biome", "format", "--write", path.join(adapterDir, "composer.json")],
            {
              cwd: root,
              stdio: "ignore",
            },
          );
          changed.push(path.join(adapterDir, "composer.json"));
          // The lock records the resolved engine version; refresh only that
          // entry so the rest of the lock stays byte-identical.
          const lockFile = path.join(root, adapterDir, "composer.lock");
          if (existsSync(lockFile)) {
            execFileSync("composer", ["update", ...siblings, "--no-install", "--no-interaction"], {
              cwd: path.join(root, adapterDir),
              stdio: "inherit",
            });
            changed.push(path.join(adapterDir, "composer.lock"));
          }
        }
      }
    }
  }
  const wordpressDir = path.join(root, "packages/php/wordpress");
  if (existsSync(path.join(wordpressDir, "composer.json"))) {
    const file = path.join(wordpressDir, "composer.json");
    const source = readFileSync(file, "utf8");
    const manifest = JSON.parse(source);
    const previousVersion = manifest.require["openreceive/openreceive"];
    manifest.require["openreceive/openreceive"] = composerConstraint(targetVersion);
    manifest.repositories[0].options.versions["openreceive/openreceive"] = targetVersion;
    if (previousVersion !== manifest.require["openreceive/openreceive"]) {
      writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
      execFileSync("npx", ["biome", "format", "--write", file], { cwd: root, stdio: "ignore" });
      changed.push("packages/php/wordpress/composer.json");
      if (existsSync(path.join(wordpressDir, "composer.lock"))) {
        execFileSync(
          "composer",
          ["update", "openreceive/openreceive", "--no-install", "--no-interaction"],
          { cwd: wordpressDir, stdio: "inherit" },
        );
        changed.push("packages/php/wordpress/composer.lock");
      }
    }
    for (const name of ["openreceive.php", "readme.txt"]) {
      const file = path.join(wordpressDir, name);
      const before = readFileSync(file, "utf8");
      const after = before
        .replace(/(^ \* Version: |^Stable tag: ).+$/m, `$1${targetVersion}`)
        .replace(
          /define\('OPENRECEIVE_PLUGIN_VERSION', '[^']+'\)/,
          `define('OPENRECEIVE_PLUGIN_VERSION', '${targetVersion}')`,
        );
      if (before !== after) {
        writeFileSync(file, after);
        changed.push(`packages/php/wordpress/${name}`);
      }
    }
  }
  // The billing-panel extensions and the PrestaShop, thirty bees, LiteCart,
  // HikaShop and Grav plugins bundle the engine like the WordPress plugin, and declare their own
  // version in Runtime::VERSION (and FOSSBilling's module manifest), which
  // their builds check.
  for (const [name, runtimePath, manifestPath] of [
    ["paymenter", "Support/Runtime.php", null],
    [
      "fossbilling",
      "src/modules/Openreceive/Support/Runtime.php",
      "src/modules/Openreceive/manifest.json",
    ],
    ["prestashop", "openreceive/src/Runtime.php", null],
    ["thirtybees", "openreceive/src/Runtime.php", null],
    ["litecart", "public_html/ext/openreceive/src/Runtime.php", null],
    ["hikashop", "plg_hikashoppayment_openreceive/src/Runtime.php", null],
    ["grav", "openreceive/src/Runtime.php", null],
    ["magento", "Model/Runtime.php", null],
  ]) {
    const extensionDir = path.join(root, "packages/php", name);
    if (!existsSync(path.join(extensionDir, "composer.json"))) continue;
    const file = path.join(extensionDir, "composer.json");
    const manifest = JSON.parse(readFileSync(file, "utf8"));
    const previousVersion = manifest.require["openreceive/openreceive"];
    manifest.require["openreceive/openreceive"] = composerConstraint(targetVersion);
    manifest.repositories[0].options.versions["openreceive/openreceive"] = targetVersion;
    if (previousVersion !== manifest.require["openreceive/openreceive"]) {
      writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
      execFileSync("npx", ["biome", "format", "--write", file], { cwd: root, stdio: "ignore" });
      changed.push(`packages/php/${name}/composer.json`);
      if (existsSync(path.join(extensionDir, "composer.lock"))) {
        execFileSync(
          "composer",
          ["update", "openreceive/openreceive", "--no-install", "--no-interaction"],
          { cwd: extensionDir, stdio: "inherit" },
        );
        changed.push(`packages/php/${name}/composer.lock`);
      }
    }
    const runtime = path.join(extensionDir, runtimePath);
    const before = readFileSync(runtime, "utf8");
    const after = before.replace(/const VERSION = '[^']+'/, `const VERSION = '${targetVersion}'`);
    if (before !== after) {
      writeFileSync(runtime, after);
      changed.push(`packages/php/${name}/${runtimePath}`);
    }
    if (manifestPath !== null) {
      const moduleManifest = path.join(extensionDir, manifestPath);
      const json = JSON.parse(readFileSync(moduleManifest, "utf8"));
      if (json.version !== targetVersion) {
        json.version = targetVersion;
        writeFileSync(moduleManifest, `${JSON.stringify(json, null, 2)}\n`);
        changed.push(`packages/php/${name}/${manifestPath}`);
      }
    }
  }
  // The Shopware plugin reports its version from Runtime::VERSION (composer.json
  // moves with the adapters above).
  const shopwareRuntime = path.join(root, SHOPWARE_DIR, "src/OpenReceive/Runtime.php");
  if (existsSync(shopwareRuntime)) {
    const before = readFileSync(shopwareRuntime, "utf8");
    const after = before.replace(/const VERSION = '[^']+'/, `const VERSION = '${targetVersion}'`);
    if (before !== after) {
      writeFileSync(shopwareRuntime, after);
      changed.push(path.join(SHOPWARE_DIR, "src/OpenReceive/Runtime.php"));
    }
  }
  // PrestaShop and thirty bees read a module's version from its main class.
  for (const name of ["prestashop", "thirtybees"]) {
    const moduleClass = `packages/php/${name}/openreceive/openreceive.php`;
    if (!existsSync(path.join(root, moduleClass))) continue;
    const before = readFileSync(path.join(root, moduleClass), "utf8");
    const after = before.replace(
      /\$this->version = '[^']+'/,
      `$this->version = '${targetVersion}'`,
    );
    if (before !== after) {
      writeFileSync(path.join(root, moduleClass), after);
      changed.push(moduleClass);
    }
  }
  // LiteCart reads a module's version from its class: the payment module's, and its job's.
  for (const name of ["payment/pm_openreceive", "jobs/job_openreceive"]) {
    const module = `packages/php/litecart/public_html/includes/modules/${name}.inc.php`;
    if (!existsSync(path.join(root, module))) continue;
    const before = readFileSync(path.join(root, module), "utf8");
    const after = before.replace(
      /public \$version = '[^']+'/,
      `public $version = '${targetVersion}'`,
    );
    if (before !== after) {
      writeFileSync(path.join(root, module), after);
      changed.push(module);
    }
  }
  // Grav reads a plugin's version from its blueprint, and its admin shows the
  // plugin's own changelog, in Grav's format.
  const gravBlueprint = "packages/php/grav/openreceive/blueprints.yaml";
  if (existsSync(path.join(root, gravBlueprint))) {
    const before = readFileSync(path.join(root, gravBlueprint), "utf8");
    const after = before.replace(/^version: .+$/m, `version: ${targetVersion}`);
    if (before !== after) {
      writeFileSync(path.join(root, gravBlueprint), after);
      changed.push(gravBlueprint);
    }
  }
  // Joomla reads each extension's version from its XML manifest: the
  // HikaShop package and its two plugins.
  for (const manifest of [
    "pkg_openreceive.xml",
    "plg_hikashoppayment_openreceive/openreceive.xml",
    "plg_console_openreceive/openreceive.xml",
  ]) {
    const file = path.join(root, "packages/php/hikashop", manifest);
    if (!existsSync(file)) continue;
    const before = readFileSync(file, "utf8");
    const after = before.replace(
      /<version>[^<]+<\/version>/,
      `<version>${targetVersion}</version>`,
    );
    if (before !== after) {
      writeFileSync(file, after);
      changed.push(`packages/php/hikashop/${manifest}`);
    }
  }
  // The Laravel demo installs both packages from their monorepo paths. Their
  // declared versions move with the release: left behind, the laravel package
  // requires an engine version no path declares, and no `composer update` in
  // the demo resolves, not even a security patch to an unrelated package.
  const demoDir = "examples/buttons/server/laravel";
  const demoFile = path.join(root, demoDir, "composer.json");
  if (existsSync(demoFile)) {
    const source = readFileSync(demoFile, "utf8");
    const manifest = JSON.parse(source);
    manifest.require["openreceive/laravel"] = composerConstraint(targetVersion);
    for (const repo of manifest.repositories ?? []) {
      for (const name of Object.keys(repo?.options?.versions ?? {})) {
        repo.options.versions[name] = targetVersion;
      }
    }
    const updated = `${JSON.stringify(manifest, null, 2)}\n`;
    if (updated !== source) {
      writeFileSync(demoFile, updated);
      execFileSync("npx", ["biome", "format", "--write", demoFile], { cwd: root, stdio: "ignore" });
      changed.push(`${demoDir}/composer.json`);
      if (existsSync(path.join(root, demoDir, "composer.lock"))) {
        execFileSync(
          "composer",
          [
            "update",
            "openreceive/openreceive",
            "openreceive/laravel",
            "--no-install",
            "--no-interaction",
          ],
          { cwd: path.join(root, demoDir), stdio: "inherit" },
        );
        changed.push(`${demoDir}/composer.lock`);
      }
    }
  }
  return changed;
}

/**
 * The composer.json Packagist sees: no `path` repositories (they point into the
 * monorepo), lockstep siblings pinned to `~version`, no `version` field.
 * Returns the rewritten text, or null when nothing needed to change.
 */
export function packagistComposerJson(source, pkg, version) {
  const manifest = JSON.parse(source);
  let changed = false;
  if (Array.isArray(manifest.repositories)) {
    const kept = manifest.repositories.filter((repo) => repo?.type !== "path");
    if (kept.length !== manifest.repositories.length) {
      changed = true;
      if (kept.length === 0) delete manifest.repositories;
      else manifest.repositories = kept;
    }
  }
  for (const sibling of pkg.lockstep) {
    const current = manifest.require?.[sibling];
    if (current !== undefined && current !== composerConstraint(version)) {
      manifest.require[sibling] = composerConstraint(version);
      changed = true;
    }
  }
  if (manifest.version !== undefined) {
    delete manifest.version;
    changed = true;
  }
  return changed ? `${JSON.stringify(manifest, null, 4)}\n` : null;
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) {
      args._.push(arg);
      continue;
    }
    const equalsIndex = arg.indexOf("=");
    const key = arg.slice(2, equalsIndex === -1 ? undefined : equalsIndex);
    if (equalsIndex !== -1) {
      const value = arg.slice(equalsIndex + 1);
      args[key] = key === "only" && args[key] !== undefined ? [].concat(args[key], value) : value;
      continue;
    }
    const next = argv[index + 1];
    const value = next !== undefined && !next.startsWith("--") ? next : true;
    if (value !== true) index += 1;
    // `--only` repeats; every other option keeps its last value.
    args[key] = key === "only" && args[key] !== undefined ? [].concat(args[key], value) : value;
  }
  return args;
}

function usage() {
  return [
    "Usage:",
    "  node tools/release/composer-release.mjs plan",
    "  node tools/release/composer-release.mjs build [--snapshot] [--only <name>]",
    "  node tools/release/composer-release.mjs publish [--dry-run] [--remote-<short> <url|remote>] [--skip-packagist]",
    "",
    "Options:",
    "  --snapshot                 Build the split from the working tree (no history) instead of",
    "                             `git subtree split` — for a dry run before the package is committed.",
    "  --only <name>              Only this Composer package (repeatable; default: all).",
    "  --out <dir>                Metadata dir (default: .release/composer/<version>).",
    "  --remote-openreceive <x>   Push target for openreceive/openreceive: a URL or a git remote name",
    "                             (default: the `composer-openreceive` remote, else git@github.com:OpenReceive/openreceive-php.git).",
    "  --remote-laravel <x>       Same for openreceive/laravel (default `composer-laravel`, else OpenReceive/openreceive-laravel).",
    "  --remote-symfony <x>       Same for openreceive/symfony-bundle (default `composer-symfony`, else OpenReceive/openreceive-symfony).",
    "  --remote-sylius <x>        Same for openreceive/sylius-plugin (default `composer-sylius`, else OpenReceive/openreceive-sylius).",
    "  --remote-shopware <x>      Same for openreceive/shopware-plugin (default `composer-shopware`, else OpenReceive/openreceive-shopware).",
    "  --branch <name>            Split repository branch to push (default: main).",
    "  --dry-run                  Print the git pushes and the Packagist poll without doing them.",
    "  --allow-dirty              Allow publish from a dirty worktree.",
    "  --skip-packagist           Do not wait for packagist.org to list the version.",
    "  --timeout <seconds>        Packagist poll timeout per package (default 1200).",
    "  --root <dir>               Repository root, useful for tests.",
  ].join("\n");
}

function run(command, args, root, options = {}) {
  return execFileSync(command, args, {
    cwd: options.cwd ?? root,
    encoding: "utf8",
    stdio: options.stdio ?? ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...(options.env ?? {}) },
    ...(options.input === undefined ? {} : { input: options.input }),
  });
}

function git(root, args, options = {}) {
  return run("git", args, root, options).trim();
}

function rootVersion(root) {
  const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  assert(SEMVER_PATTERN.test(manifest.version), "root package version must be semver");
  return manifest.version;
}

function gitStatus(root) {
  try {
    return git(root, ["status", "--porcelain"]);
  } catch {
    return "";
  }
}

function hasSubtree(root) {
  try {
    run("git", ["subtree", "-h"], root);
    return true;
  } catch (error) {
    // git-subtree prints its usage and exits 129; "not a git command" is the real absence.
    return !String(error.stderr ?? error.message).includes("is not a git command");
  }
}

function trackedInHead(root, dir) {
  try {
    return git(root, ["ls-tree", "-d", "HEAD", dir]).length > 0;
  } catch {
    return false;
  }
}

function selectPackages(args) {
  const only = args.only === undefined ? [] : [].concat(args.only);
  const selected =
    only.length === 0
      ? COMPOSER_PACKAGES
      : COMPOSER_PACKAGES.filter((pkg) => only.includes(pkg.name) || only.includes(pkg.short));
  assert(
    selected.length > 0,
    `--only matched no package (known: ${COMPOSER_PACKAGES.map((p) => p.name).join(", ")})`,
  );
  return selected;
}

export function branchName(pkg, version) {
  return `release/composer/${pkg.short}/${version}`;
}

function outDirFor(root, version, args) {
  return path.resolve(root, String(args.out ?? path.join(".release", "composer", version)));
}

/** Assert the engine's Version.php and the framework adapters' constraints follow the root version. */
export function assertPhpVersionsReady(root) {
  const version = rootVersion(root);
  const phpVersion = readPhpVersion(root);
  assert.equal(
    phpVersion,
    version,
    `${PHP_VERSION_FILE}: VERSION ${phpVersion} must match workspace version ${version} (run npm run release:prepare)`,
  );
  for (const { file, constraint } of readAdapterConstraints(root)) {
    assert.equal(
      constraint,
      composerConstraint(version),
      `${file}: openreceive/openreceive constraint ${constraint} must be ${composerConstraint(version)} (run npm run release:prepare)`,
    );
  }
  return version;
}

/** A commit whose tree is the package directory, from history (subtree) or the working tree (snapshot). */
function splitCommit(root, pkg, version, snapshot) {
  if (!snapshot) {
    assert(
      trackedInHead(root, pkg.dir),
      `${pkg.dir} is not committed in HEAD; commit it, or pass --snapshot for a working-tree dry run.`,
    );
    assert(
      hasSubtree(root),
      "git subtree is not installed (git's contrib/subtree); pass --snapshot to build without it.",
    );
    console.error(`splitting ${pkg.dir} from history (git subtree split)…`);
    return git(root, ["subtree", "split", `--prefix=${pkg.dir}`, "HEAD"]);
  }
  console.error(`snapshotting ${pkg.dir} from the working tree…`);
  const index = path.join(scratchDirectory(), "index");
  const env = { GIT_INDEX_FILE: index };
  // A fresh index with the directory's tracked-or-trackable files: .gitignore applies, so vendor/ stays out.
  git(root, ["add", "--", pkg.dir], { env });
  const tree = git(root, ["write-tree"], { env });
  const subtree = git(root, ["rev-parse", `${tree}:${pkg.dir}`]);
  const head = git(root, ["rev-parse", "--short", "HEAD"]);
  return git(root, [
    "commit-tree",
    subtree,
    "-m",
    `${pkg.name} ${version} (snapshot of ${pkg.dir} at ${head})`,
  ]);
}

/** The built files a split carries, checked against the release: { path in split: source file }. */
export function splitAssets(root, pkg, version) {
  const assets = Object.entries(pkg.assets ?? {});
  if (assets.length === 0) return [];
  const manifestFile = path.join(root, STANDALONE_DIR, "MANIFEST.json");
  assert(
    existsSync(manifestFile),
    `${pkg.name} carries the standalone checkout: run npm run build:standalone first.`,
  );
  const built = JSON.parse(readFileSync(manifestFile, "utf8")).version;
  assert.equal(
    built,
    version,
    `${STANDALONE_DIR} is version ${built}, not ${version}; rebuild it.`,
  );
  return assets.map(([target, source]) => {
    assert(
      existsSync(path.join(root, source)),
      `${source} is missing; run npm run build:standalone.`,
    );
    return { target, source: path.join(root, source) };
  });
}

/** A folder for a throwaway git index, removed when the process ends. */
function scratchDirectory() {
  const directory = mkdtempSync(path.join(tmpdir(), "openreceive-composer-"));
  process.once("exit", () => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** The Packagist fix-up commit on top of the split, when composer.json or the built assets need it. */
function packagistCommit(root, pkg, version, commit) {
  const source = git(root, ["show", `${commit}:composer.json`]);
  const rewritten = packagistComposerJson(source, pkg, version);
  const assets = splitAssets(root, pkg, version);
  if (rewritten === null && assets.length === 0) return commit;
  const index = path.join(scratchDirectory(), "index");
  const env = { GIT_INDEX_FILE: index };
  git(root, ["read-tree", commit], { env });
  if (rewritten !== null) {
    const blob = run("git", ["hash-object", "-w", "--stdin"], root, {
      stdio: ["pipe", "pipe", "pipe"],
      input: rewritten,
    }).trim();
    git(root, ["update-index", "--add", "--cacheinfo", `100644,${blob},composer.json`], { env });
  }
  for (const { target, source: file } of assets) {
    const blob = git(root, ["hash-object", "-w", "--", file]);
    git(root, ["update-index", "--add", "--cacheinfo", `100644,${blob},${target}`], { env });
  }
  const tree = git(root, ["write-tree"], { env });
  // A retry must reproduce the same immutable version tag, regardless of the
  // runner's identity or wall clock. The split commit supplies the timestamp.
  const date = git(root, ["show", "-s", "--format=%cI", commit]);
  return git(
    root,
    [
      "commit-tree",
      tree,
      "-p",
      commit,
      "-m",
      `release: composer.json for Packagist ${version}\n\nThe monorepo's path repository is stripped and lockstep siblings are pinned to ${composerConstraint(version)}.${assets.length > 0 ? `\nAdded from the ${version} build: ${assets.map(({ target }) => target).join(", ")}.` : ""}`,
    ],
    {
      env: {
        GIT_AUTHOR_NAME: "OpenReceive",
        GIT_AUTHOR_EMAIL: "info@openreceive.org",
        GIT_COMMITTER_NAME: "OpenReceive",
        GIT_COMMITTER_EMAIL: "info@openreceive.org",
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_DATE: date,
      },
    },
  );
}

function verifySplit(root, pkg, version, commit) {
  const source = git(root, ["show", `${commit}:composer.json`]);
  const manifest = JSON.parse(source);
  assert.equal(
    manifest.name,
    pkg.name,
    `${pkg.name}: split root composer.json names ${manifest.name}`,
  );
  assert(
    manifest.version === undefined,
    `${pkg.name}: composer.json must not carry a version field (Packagist versions from tags)`,
  );
  for (const repo of manifest.repositories ?? []) {
    assert(
      repo.type !== "path",
      `${pkg.name}: split composer.json still has a path repository (${repo.url})`,
    );
  }
  for (const sibling of pkg.lockstep) {
    const constraint = manifest.require?.[sibling];
    if (constraint !== undefined) {
      assert.equal(
        constraint,
        composerConstraint(version),
        `${pkg.name}: ${sibling} constraint ${constraint} is not ${composerConstraint(version)}`,
      );
    }
  }
  for (const target of Object.keys(pkg.assets ?? {})) {
    assert(
      git(root, ["ls-tree", "--name-only", commit, "--", target]) === target,
      `${pkg.name}: the split lacks ${target}`,
    );
  }
  if (pkg.dir === PHP_ENGINE_DIR) {
    const phpVersion = git(root, ["show", `${commit}:src/Version.php`]).match(
      /VERSION = '([^']+)'/,
    )?.[1];
    assert.equal(
      phpVersion,
      version,
      `${pkg.name}: src/Version.php in the split says ${phpVersion}`,
    );
  }
}

function reusableSplits(root, args, version, outDir) {
  if (args.snapshot === true || gitStatus(root).length !== 0) return undefined;
  try {
    const head = git(root, ["rev-parse", "HEAD"]);
    return selectPackages(args).map((pkg) => {
      const record = JSON.parse(readFileSync(path.join(outDir, `${pkg.short}.json`), "utf8"));
      assert.equal(record.source_commit, head);
      assert.equal(record.name, pkg.name);
      assert.equal(record.version, version);
      assert.equal(record.branch, branchName(pkg, version));
      assert.equal(record.tag, `v${version}`);
      assert.equal(record.split_repository, pkg.splitRepo);
      // Verify the complete source tree, then reproduce the cheap composer.json
      // fix-up. This avoids traversing the full history with git subtree again.
      assert.equal(
        git(root, ["rev-parse", `${record.split_commit}^{tree}`]),
        git(root, ["rev-parse", `${head}:${pkg.dir}`]),
      );
      assert.equal(packagistCommit(root, pkg, version, record.split_commit), record.commit);
      assert.equal(
        git(root, ["rev-parse", `refs/tags/composer/${pkg.short}/v${version}`]),
        record.commit,
      );
      verifySplit(root, pkg, version, record.commit);
      return record;
    });
  } catch {
    return undefined;
  }
}

function buildSplits(root, args) {
  const version = assertPhpVersionsReady(root);
  const outDir = outDirFor(root, version, args);
  const cached = reusableSplits(root, args, version, outDir);
  if (cached) {
    console.error(`reusing ${cached.length} verified Composer split(s) for HEAD`);
    return { version, outDir, built: cached };
  }
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const built = [];
  for (const pkg of selectPackages(args)) {
    assert(
      existsSync(path.join(root, pkg.dir, "composer.json")),
      `${pkg.dir}/composer.json is missing; the ${pkg.name} package is not in this checkout (use --only to release the others)`,
    );
    const split = splitCommit(root, pkg, version, args.snapshot === true);
    const commit = packagistCommit(root, pkg, version, split);
    verifySplit(root, pkg, version, commit);
    const branch = branchName(pkg, version);
    git(root, ["update-ref", `refs/heads/${branch}`, commit]);
    git(root, ["update-ref", `refs/tags/composer/${pkg.short}/v${version}`, commit]);
    const record = {
      name: pkg.name,
      version,
      branch,
      commit,
      tag: `v${version}`,
      split_repository: pkg.splitRepo,
      source_commit: args.snapshot === true ? null : git(root, ["rev-parse", "HEAD"]),
      split_commit: split,
      source: args.snapshot === true ? "working tree" : `git subtree split of ${pkg.dir} at HEAD`,
      fixup_commit: commit !== split,
    };
    writeFileSync(path.join(outDir, `${pkg.short}.json`), `${JSON.stringify(record, null, 2)}\n`);
    built.push(record);
    console.error(
      `built ${pkg.name} ${version}: ${branch} @ ${commit.slice(0, 12)}${commit !== split ? " (+ Packagist composer.json fix-up)" : ""}`,
    );
  }
  return { version, outDir, built };
}

function remoteFor(root, pkg, args) {
  const requested = args[`remote-${pkg.short}`];
  if (typeof requested === "string" && requested.length > 0) return requested;
  try {
    return git(root, ["remote", "get-url", pkg.remote]);
  } catch {
    return `git@github.com:${pkg.splitRepo}.git`;
  }
}

/** The metadata URL Composer itself installs from — updated within minutes of a crawl. */
export function packagistMetadataUrl(name) {
  return `https://repo.packagist.org/p2/${name}.json`;
}

/**
 * Polls the p2 metadata Composer resolves against, not the packagist.org
 * `/packages/<name>.json` page API: that page is cached for hours after a new
 * package's first crawl and reported an empty version list for
 * openreceive/laravel long after `composer show -a` already installed 0.4.5.
 */
async function packagistHasVersion(name, version) {
  const response = await fetch(packagistMetadataUrl(name), {
    headers: { accept: "application/json", "user-agent": "openreceive-release" },
  });
  if (response.status === 404) return false;
  if (!response.ok) throw new Error(`packagist.org answered ${response.status} for ${name}`);
  const body = await response.json();
  const versions = body?.packages?.[name] ?? [];
  const normalized = composerNormalizedVersion(version);
  return versions.some((entry) => entry?.version_normalized === normalized);
}

async function waitForPackagist(name, version, timeoutSeconds) {
  const deadline = Date.now() + timeoutSeconds * 1000;
  for (;;) {
    if (await packagistHasVersion(name, version)) return true;
    if (Date.now() >= deadline) return false;
    console.error(`waiting for packagist.org to list ${name} ${version}…`);
    await new Promise((resolve) => setTimeout(resolve, 15_000));
  }
}

async function publishSplits(root, args) {
  const dryRun = args["dry-run"] === true;
  if (!dryRun && args["allow-dirty"] !== true) {
    assert(
      gitStatus(root).length === 0,
      "composer publish requires a clean git worktree. Commit/stash changes or pass --allow-dirty.",
    );
  }
  const { version, built } = buildSplits(root, args);
  const branch = String(args.branch ?? "main");
  const packages = built.map((record) => ({
    record,
    pkg: COMPOSER_PACKAGES.find((entry) => entry.name === record.name),
  }));
  for (const { record, pkg } of packages) {
    const remote = remoteFor(root, pkg, args);
    const pushes = [
      ["push", "--force", remote, `${record.commit}:refs/heads/${branch}`],
      ["push", remote, `refs/tags/composer/${pkg.short}/v${version}:refs/tags/v${version}`],
    ];
    for (const pushArgs of pushes) {
      if (dryRun) {
        console.log(`dry-run: git ${pushArgs.join(" ")}`);
        continue;
      }
      console.error(`git ${pushArgs.join(" ")}`);
      run("git", pushArgs, root, { stdio: "inherit" });
    }
  }
  // Every split is pushed before the first wait: Packagist's crawl from the
  // GitHub hook has taken over ten minutes per package (0.4.19), so waiting
  // in turn would leave the later packages unpushed when a wait times out.
  for (const { pkg } of packages) {
    if (args["skip-packagist"] === true) continue;
    if (dryRun) {
      console.log(`dry-run: poll ${packagistMetadataUrl(pkg.name)} for ${version}`);
      continue;
    }
    const listed = await waitForPackagist(pkg.name, version, Number(args.timeout ?? 1200));
    assert(
      listed,
      `${pkg.name} ${version} did not appear on packagist.org in time. Packagist auto-updates from the GitHub hook on ${pkg.splitRepo}; check the package page or trigger an update by hand.`,
    );
    console.error(`packagist.org lists ${pkg.name} ${version}`);
  }
  console.log(
    `${dryRun ? "Dry-run planned" : "Published"} ${built.length} Composer package(s) for ${version}.`,
  );
}

function printPlan(root, args) {
  const version = rootVersion(root);
  console.log(`OpenReceive Composer release plan (workspace ${version}):`);
  const phpVersion = readPhpVersion(root);
  console.log(
    `- ${PHP_VERSION_FILE}: ${phpVersion ?? "missing"} [${phpVersion === version ? "ok" : "DRIFT"}]`,
  );
  for (const { file, constraint } of readAdapterConstraints(root)) {
    console.log(
      `- ${file}: ${constraint ?? "(no constraint)"}` +
        ` [${constraint === composerConstraint(version) ? "ok" : "DRIFT"}]`,
    );
  }
  console.log(
    `- git subtree: ${hasSubtree(root) ? "available" : "MISSING (build needs --snapshot)"}`,
  );
  for (const pkg of COMPOSER_PACKAGES) {
    const present = existsSync(path.join(root, pkg.dir, "composer.json"));
    const committed = present && trackedInHead(root, pkg.dir);
    console.log(
      `- ${pkg.name}: ${present ? pkg.dir : "NOT IN THIS CHECKOUT"}${present ? (committed ? " (committed)" : " (uncommitted: build needs --snapshot)") : ""}` +
        ` → ${remoteFor(root, pkg, args)} branch ${String(args.branch ?? "main")}, tag v${version}` +
        `${pkg.lockstep.length > 0 ? `; pins ${pkg.lockstep.join(", ")} to ${composerConstraint(version)} in the split` : ""}`,
    );
  }
  console.log(`metadata: ${path.relative(root, outDirFor(root, version, args))}`);
  console.log("");
  console.log("Next commands:");
  if (
    phpVersion !== version ||
    readAdapterConstraints(root).some(
      ({ constraint }) => constraint !== composerConstraint(version),
    )
  ) {
    console.log("- npm run release:prepare -- --version <x.y.z>  (fix version drift)");
  }
  console.log("- npm run release:composer:build");
  console.log(
    "- git push origin v<version>   # .github/workflows/publish-composer.yml pushes the splits (approve the packagist environment)",
  );
  console.log(
    "- fallback: npm run release:composer:publish   # pushes from this machine, then waits for packagist.org",
  );
}

async function main() {
  const [command, ...argv] = process.argv.slice(2);
  if (!command || command === "help" || command === "--help") {
    console.log(usage());
    return;
  }
  const args = parseArgs(argv);
  const root = path.resolve(String(args.root ?? process.cwd()));
  if (command === "plan") {
    printPlan(root, args);
    return;
  }
  if (command === "build") {
    const result = buildSplits(root, args);
    console.log(
      `Built ${result.built.length} Composer split(s) for ${result.version}; metadata in ${path.relative(root, result.outDir)}.`,
    );
    return;
  }
  if (command === "publish") {
    await publishSplits(root, args);
    return;
  }
  throw new Error(`Unknown composer release command: ${command}\n${usage()}`);
}

const invokedDirectly =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
