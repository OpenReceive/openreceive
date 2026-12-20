#!/usr/bin/env node

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildPackageTarballs,
  createPackageBuildWorkspace,
  discoverWorkspacePackages,
  npmEnv,
  readJson,
  runNpm,
} from "../package/build-artifacts.mjs";
import { runPackageTasks } from "../package/parallel.mjs";
import { OPENRECEIVE_PUBLIC_PACKAGE_NAMES } from "../package/public-packages.mjs";
import { smokePackageTarballs } from "../validate/package-smoke.mjs";
import {
  LARAVEL_COMPOSER_JSON,
  PHP_VERSION_FILE,
  SHOPWARE_COMPOSER_JSON,
  SYLIUS_COMPOSER_JSON,
  SYMFONY_COMPOSER_JSON,
  updatePhpVersions,
} from "./composer-release.mjs";
import { GEM_NAMES, gemDir, gemVersionFilePath } from "./gem-release.mjs";
import { LIVE_GATE_COMMAND, liveGateProblem } from "./live-gate.mjs";
import {
  NOPCOMMERCE_PLUGIN_CSPROJ,
  NOPCOMMERCE_PLUGIN_JSON,
  updateNopCommerceVersions,
} from "./nopcommerce-plugin.mjs";
import { DOTNET_PACKAGE_CSPROJS, updateDotnetPackageVersions } from "./nuget-release.mjs";
import { PYTHON_VERSION_FILE, pep440Version, updatePythonVersion } from "./pypi-release.mjs";

const PUBLIC_PACKAGE_NAMES = OPENRECEIVE_PUBLIC_PACKAGE_NAMES;
const PUBLIC_PACKAGE_SET = new Set(PUBLIC_PACKAGE_NAMES);
const VERSION_INCREMENTS = new Set(["major", "minor", "patch"]);
const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function parseArgs(argv) {
  const args = {
    _: [],
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) {
      args._.push(arg);
      continue;
    }

    const equalsIndex = arg.indexOf("=");
    const key = arg.slice(2, equalsIndex === -1 ? undefined : equalsIndex);
    if (equalsIndex !== -1) {
      args[key] = arg.slice(equalsIndex + 1);
      continue;
    }

    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith("--")) {
      args[key] = next;
      index += 1;
    } else {
      args[key] = true;
    }
  }

  return args;
}

function rootFromArgs(args) {
  return path.resolve(String(args.root ?? process.cwd()));
}

function usage() {
  return [
    "Usage:",
    "  npm run release:plan -- --version patch",
    "  npm run release:prepare -- --version 0.1.1",
    "  npm run release:stamp",
    "  npm run release:publish -- --tag latest [--otp 123456]",
    "",
    "Options:",
    "  --version <patch|minor|major|x.y.z>  Version increment or exact target.",
    "  --tag <npm-tag>                     npm dist-tag for publish (default: latest).",
    "  --out <dir>                         Release output dir (default: .release/npm/<version>).",
    "  --dry-run                           Show changes or npm publish commands without applying (skips test:ci).",
    "  --allow-dirty                       Allow prepare/publish from a dirty worktree.",
    "  --skip-tests                        Skip npm run test:ci during publish (automatic when CI",
    "                                      and Release Dry Run are green on HEAD).",
    "  --otp <code>                        npm one-time password for publish.",
    "  --skip-live-gate <reason>           Stamp without the live wallet gate (npm run test:live:gate),",
    "                                      for a stated reason that goes in the release notes.",
    "  --root <dir>                        Repository root, useful for tests.",
  ].join("\n");
}

function readRootPackage(root) {
  return readJson(path.join(root, "package.json"));
}

function writeJsonFile(filePath, value) {
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function assertSemver(version, label = "version") {
  assert(SEMVER_PATTERN.test(version), `${label} must be a semver version, got ${version}`);
}

// npm's semver `inc` rules, spelled out because the release surface is a
// prerelease line: incrementing a prerelease RELEASES it when the increment
// is already reached by dropping the tag (patch of 0.2.0-alpha.0 is 0.2.0),
// and otherwise increments the release core as usual.
function incrementVersion(currentVersion, increment) {
  const match = SEMVER_PATTERN.exec(currentVersion);
  assert(match, `current version must be a semver version, got ${currentVersion}`);
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const prerelease = match[4] !== undefined;

  if (increment === "major") {
    if (prerelease && minor === 0 && patch === 0) return `${major}.0.0`;
    return `${major + 1}.0.0`;
  }
  if (increment === "minor") {
    if (prerelease && patch === 0) return `${major}.${minor}.0`;
    return `${major}.${minor + 1}.0`;
  }
  if (prerelease) return `${major}.${minor}.${patch}`;
  return `${major}.${minor}.${patch + 1}`;
}

function resolveTargetVersion(currentVersion, requestedVersion) {
  assert(requestedVersion, "--version is required");
  if (VERSION_INCREMENTS.has(requestedVersion)) {
    const target = incrementVersion(currentVersion, requestedVersion);
    assertSemver(target, "computed version");
    return target;
  }

  assertSemver(requestedVersion);
  return requestedVersion;
}

function run(command, args, root, options = {}) {
  const npmCache = path.join(root, ".release", "npm-cache");
  const extraEnv = options.env === undefined ? {} : options.env;
  if (command === "npm") mkdirSync(npmCache, { recursive: true });
  return execFileSync(command, args, {
    cwd: root,
    encoding: "utf8",
    stdio: options.stdio ?? ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      npm_config_audit: "false",
      npm_config_fund: "false",
      ...(command === "npm" ? { npm_config_cache: npmCache } : {}),
      ...extraEnv,
    },
  });
}

// The two workflows that run on every push of a release commit — CI
// (test:ci:core, the Ruby lanes, the Rails example) and Release Dry Run
// (check:release, the package builds and smoke, the demo builds, build:docs;
// tools/validate/check-workflows.mjs pins the step lists) — together cover
// every step of `npm run test:ci`. When both are green on the exact commit
// being published, running the suite again locally proves nothing, so publish
// skips it and says so. Anything short of that certainty — gh missing or
// logged out, a run missing, failed or still in progress, a worktree that
// differs from HEAD — runs the suite as before.
const RELEASE_GATE_WORKFLOWS = ["CI", "Release Dry Run"];

function greenReleaseGateRuns(root) {
  if (gitStatus(root).length !== 0) return undefined;
  let runs;
  try {
    const head = run("git", ["rev-parse", "HEAD"], root).trim();
    const fields = "workflowName,status,conclusion,url";
    const list = ["run", "list", "--commit", head, "--limit", "50", "--json", fields];
    runs = JSON.parse(run("gh", list, root));
  } catch {
    return undefined;
  }
  const green = RELEASE_GATE_WORKFLOWS.map((name) =>
    runs.find(
      (entry) =>
        entry.workflowName === name &&
        entry.status === "completed" &&
        entry.conclusion === "success",
    ),
  );
  return green.every(Boolean) ? green : undefined;
}

function gitStatus(root) {
  try {
    return run("git", ["status", "--porcelain"], root).trim();
  } catch {
    return "";
  }
}

function assertCleanWorktree(root, args, action) {
  if (args["allow-dirty"] === true || args["dry-run"] === true) return;
  const status = gitStatus(root);
  assert(
    status.length === 0,
    `${action} requires a clean git worktree. Commit/stash changes or pass --allow-dirty.`,
  );
}

// Every root package.json workspace glob, as directories. Renaming or moving a
// demo tree means editing THIS list and nothing else — the 0.3.1 release found
// both halves of what happens otherwise: manifests keep their old
// `@openreceive/*` pins, and the lockfile refresh goes to the registry for a
// package that is private by construction.
const WORKSPACE_ROOTS = ["packages/js", "examples/buttons/server"];

function workspaceDirs(root) {
  const dirs = [];
  for (const workspaceRoot of WORKSPACE_ROOTS.map((entry) => path.join(root, entry))) {
    if (!existsSync(workspaceRoot)) continue;
    for (const entry of readdirSync(workspaceRoot)) {
      const candidate = path.join(workspaceRoot, entry);
      if (statSync(candidate, { throwIfNoEntry: false })?.isDirectory()) dirs.push(candidate);
    }
  }
  return dirs.sort();
}

function workspaceManifestPaths(root) {
  const paths = [path.join(root, "package.json")];
  for (const dir of workspaceDirs(root)) {
    const candidate = path.join(dir, "package.json");
    if (existsSync(candidate)) paths.push(candidate);
  }
  return paths.sort();
}

function updateVersions(root, targetVersion) {
  const rootPackage = readRootPackage(root);
  const currentVersion = rootPackage.version;
  const changed = [];

  for (const manifestPath of workspaceManifestPaths(root)) {
    const manifest = readJson(manifestPath);
    let modified = false;

    if (manifest.version !== undefined && manifest.version !== targetVersion) {
      manifest.version = targetVersion;
      modified = true;
    }

    for (const field of [
      "dependencies",
      "devDependencies",
      "peerDependencies",
      "optionalDependencies",
    ]) {
      const dependencies = manifest[field];
      if (dependencies === undefined) continue;
      for (const dependency of Object.keys(dependencies)) {
        if (dependency.startsWith("@openreceive/") && dependencies[dependency] !== targetVersion) {
          dependencies[dependency] = targetVersion;
          modified = true;
        }
      }
    }

    if (modified) {
      writeJsonFile(manifestPath, manifest);
      changed.push(path.relative(root, manifestPath));
    }
  }

  changed.push(...updateRubyGemVersions(root, currentVersion, targetVersion));
  changed.push(...updatePackageChangelogs(root, currentVersion, targetVersion));
  // The PyPI distribution reads its version from _version.py (PEP 440 at the
  // boundary: 0.5.0-alpha.1 → 0.5.0a1); uv.lock records no version for the
  // editable project, so nothing else in packages/python moves.
  changed.push(...updatePythonVersion(root, targetVersion));
  changed.push(...updatePhpVersions(root, targetVersion));
  // The nopCommerce plugin ships in the general release, so its plugin.json moves with it
  // (the BTCPay plugin's csproj does not).
  changed.push(...updateNopCommerceVersions(root, targetVersion));
  // The NuGet packages (OpenReceive, OpenReceive.AspNetCore) read their version
  // from each csproj's <Version>; the BTCPay plugin keeps its own (nopCommerce moves above).
  changed.push(...updateDotnetPackageVersions(root, targetVersion));
  changed.push(...refreshPathGemLockfiles(root));
  changed.push(...updateTextVersionReferences(root, currentVersion, targetVersion));
  run("npm", ["install", "--package-lock-only", "--ignore-scripts"], root, {
    stdio: ["ignore", "pipe", "pipe"],
  });
  changed.push("package-lock.json");

  return [...new Set(changed)].sort();
}

// The Ruby gems version in lockstep with the npm workspace: prepare rewrites
// their VERSION constants and changelog headings alongside the JS manifests.
function updateRubyGemVersions(root, currentVersion, targetVersion) {
  const changed = [];
  for (const name of GEM_NAMES) {
    const versionPath = gemVersionFilePath(root, name);
    if (existsSync(versionPath)) {
      const source = readFileSync(versionPath, "utf8");
      const updated = source.replace(/VERSION = "[^"]+"/, `VERSION = "${targetVersion}"`);
      if (updated !== source) {
        writeFileSync(versionPath, updated);
        changed.push(path.relative(root, versionPath));
      }
    }

    const changelogPath = path.join(gemDir(root, name), "CHANGELOG.md");
    if (existsSync(changelogPath)) {
      const source = readFileSync(changelogPath, "utf8");
      const updated = bumpChangelogHeading(source, currentVersion, targetVersion);
      if (updated !== source) {
        writeFileSync(changelogPath, updated);
        changed.push(path.relative(root, changelogPath));
      }
    }
  }
  return changed;
}

// An npm package that ships its own CHANGELOG.md (Vendure's plugin directory
// displays the one in @openreceive/vendure) gets the gem changelogs' headings:
// prepare opens the new version's section and stamp dates it.
function packageChangelogPaths(root) {
  const packagesRoot = path.join(root, "packages/js");
  return workspaceDirs(root)
    .filter((dir) => path.dirname(dir) === packagesRoot)
    .map((dir) => path.join(dir, "CHANGELOG.md"))
    .filter((changelogPath) => existsSync(changelogPath));
}

function updatePackageChangelogs(root, currentVersion, targetVersion) {
  const changed = [];
  for (const changelogPath of packageChangelogPaths(root)) {
    const source = readFileSync(changelogPath, "utf8");
    const updated = bumpChangelogHeading(source, currentVersion, targetVersion);
    if (updated !== source) {
      writeFileSync(changelogPath, updated);
      changed.push(path.relative(root, changelogPath));
    }
  }
  return changed;
}

// A demo that consumes the gems by `path` pins their versions in its own
// Gemfile.lock, so rewriting the VERSION constants is only half a bump. CI runs
// bundler in deployment mode, where a lockfile that disagrees with the gemspec
// is exit 16 — "the gemspecs for path gems changed, but the lockfile can't be
// updated because frozen mode is set" — and not a re-resolve. Local test:ci
// never sees it, because nothing here sets frozen.
//
// `--local` is what keeps this honest: it forbids the network, so the only
// lines that can move are the path specs prepare just rewrote. A release is not
// the place to discover that some unrelated gem has a newer build.
function refreshPathGemLockfiles(root) {
  const changed = [];
  for (const dir of workspaceDirs(root)) {
    const lockfile = path.join(dir, "Gemfile.lock");
    if (!existsSync(lockfile) || !existsSync(path.join(dir, "Gemfile"))) continue;
    const before = readFileSync(lockfile, "utf8");
    run("bundle", ["lock", "--local"], dir);
    if (readFileSync(lockfile, "utf8") !== before) changed.push(path.relative(root, lockfile));
  }
  return changed;
}

// Rename the current unreleased heading, or open a fresh unreleased section
// when the current version's heading was already date-stamped for release.
function bumpChangelogHeading(source, currentVersion, targetVersion) {
  const unreleasedHeading = new RegExp(`^## ${escapeRegExp(currentVersion)} - Unreleased$`, "m");
  if (unreleasedHeading.test(source)) {
    return source.replace(unreleasedHeading, `## ${targetVersion} - Unreleased`);
  }
  if (new RegExp(`^## ${escapeRegExp(targetVersion)} - `, "m").test(source)) {
    return source;
  }
  return source.replace(/^# Changelog$/m, `# Changelog\n\n## ${targetVersion} - Unreleased`);
}

function updateTextVersionReferences(root, currentVersion, targetVersion) {
  const changed = [];
  const changelogPath = path.join(root, "CHANGELOG.md");
  const releaseDocsPath = path.join(root, "docs/internal/release-process.md");

  if (existsSync(changelogPath)) {
    const source = readFileSync(changelogPath, "utf8");
    const updated = bumpChangelogHeading(source, currentVersion, targetVersion);
    if (updated !== source) {
      writeFileSync(changelogPath, updated);
      changed.push("CHANGELOG.md");
    }
  }

  if (existsSync(releaseDocsPath)) {
    const source = readFileSync(releaseDocsPath, "utf8");
    const updated = source
      .replace(
        new RegExp(`OpenReceive \`${escapeRegExp(currentVersion)}\``, "g"),
        `OpenReceive \`${targetVersion}\``,
      )
      .replace(new RegExp(`v${escapeRegExp(currentVersion)}`, "g"), `v${targetVersion}`);
    if (updated !== source) {
      writeFileSync(releaseDocsPath, updated);
      changed.push("docs/internal/release-process.md");
    }
  }

  // These quickstarts link their release ZIP by version.
  for (const [quickstart, zip] of [
    ["docs/guides/quickstart-woocommerce.md", "wordpress"],
    ["docs/guides/quickstart-edd.md", "wordpress"],
    ["docs/guides/quickstart-paymenter.md", "paymenter"],
    ["docs/guides/quickstart-fossbilling.md", "fossbilling"],
    ["docs/guides/quickstart-prestashop.md", "prestashop"],
    ["docs/guides/quickstart-thirtybees.md", "thirtybees"],
    ["docs/guides/quickstart-litecart.md", "litecart"],
    ["docs/guides/quickstart-hikashop.md", "hikashop"],
    ["docs/guides/quickstart-grav.md", "grav"],
    ["docs/guides/quickstart-odoo.md", "odoo"],
  ]) {
    const quickstartPath = path.join(root, quickstart);
    if (!existsSync(quickstartPath)) continue;
    const source = readFileSync(quickstartPath, "utf8");
    const updated = source
      .replaceAll(`v${currentVersion}`, `v${targetVersion}`)
      .replaceAll(`${zip}-${currentVersion}.zip`, `${zip}-${targetVersion}.zip`);
    if (updated !== source) {
      writeFileSync(quickstartPath, updated);
      changed.push(quickstart);
    }
  }

  // The Odoo module's manifest, and the pip pin its README, store page and
  // quickstart give.
  // Odoo takes a module version of digits only.
  const odooFrom = currentVersion.split("-")[0];
  const odooTo = targetVersion.split("-")[0];
  for (const file of [
    "packages/python/odoo/payment_openreceive/__manifest__.py",
    "packages/python/odoo/payment_openreceive/static/description/index.html",
    "packages/python/odoo/README.md",
    "docs/guides/quickstart-odoo.md",
  ]) {
    const filePath = path.join(root, file);
    if (!existsSync(filePath)) continue;
    const source = readFileSync(filePath, "utf8");
    const updated = source
      .replaceAll(`"version": "${odooFrom}"`, `"version": "${odooTo}"`)
      .replaceAll(
        `openreceive==${pep440Version(currentVersion)}`,
        `openreceive==${pep440Version(targetVersion)}`,
      );
    if (updated !== source) {
      writeFileSync(filePath, updated);
      changed.push(file);
    }
  }

  return changed;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function publicPackages(root) {
  const packages = discoverWorkspacePackages({ root });
  return packages.filter(({ manifest }) => PUBLIC_PACKAGE_SET.has(manifest.name));
}

function releasePlan(root, targetVersion, args) {
  const packages = discoverWorkspacePackages({ root });
  const packageNames = packages.map(({ manifest }) => manifest.name);
  const missing = PUBLIC_PACKAGE_NAMES.filter((name) => !packageNames.includes(name));
  assert.deepEqual(missing, [], `Missing public package(s): ${missing.join(", ")}`);

  const outDir = path.relative(root, releaseOutDir(root, targetVersion, args));
  const rootPackage = readRootPackage(root);
  const dirty = gitStatus(root).length > 0;

  return {
    currentVersion: rootPackage.version,
    targetVersion,
    npmTag: String(args.tag ?? "latest"),
    outputDirectory: outDir,
    dirty,
    publicPackages: PUBLIC_PACKAGE_NAMES,
    commands: [
      `npm run release:prepare -- --version ${targetVersion}`,
      `npm run release:publish -- --tag ${args.tag ?? "latest"}`,
    ],
  };
}

function printPlan(plan, args) {
  if (args.json === true) {
    console.log(JSON.stringify(plan, null, 2));
    return;
  }

  console.log(`OpenReceive npm release plan: ${plan.currentVersion} -> ${plan.targetVersion}`);
  console.log(`npm tag: ${plan.npmTag}`);
  console.log(`tarballs: ${plan.outputDirectory}`);
  console.log(`worktree: ${plan.dirty ? "dirty" : "clean"}`);
  console.log("");
  console.log("Public packages to publish:");
  for (const name of plan.publicPackages) console.log(`- ${name}@${plan.targetVersion}`);
  console.log("");
  console.log("Next commands:");
  for (const command of plan.commands) console.log(`- ${command}`);
}

function releaseOutDir(root, targetVersion, args) {
  return path.resolve(root, String(args.out ?? path.join(".release", "npm", targetVersion)));
}

function dryRunPrepare(root, targetVersion) {
  const rootPackage = readRootPackage(root);
  const currentVersion = rootPackage.version;
  const files = workspaceManifestPaths(root).map((filePath) => path.relative(root, filePath));
  const gemFiles = GEM_NAMES.flatMap((name) => [
    path.relative(root, gemVersionFilePath(root, name)),
    path.relative(root, path.join(gemDir(root, name), "CHANGELOG.md")),
  ]);
  return {
    currentVersion,
    targetVersion,
    files: [
      ...files,
      ...gemFiles,
      ...packageChangelogPaths(root).map((changelogPath) => path.relative(root, changelogPath)),
      PYTHON_VERSION_FILE,
      PHP_VERSION_FILE,
      ...DOTNET_PACKAGE_CSPROJS,
      LARAVEL_COMPOSER_JSON,
      SYMFONY_COMPOSER_JSON,
      "packages/php/symfony/composer.lock",
      SYLIUS_COMPOSER_JSON,
      "packages/php/sylius/composer.lock",
      SHOPWARE_COMPOSER_JSON,
      "packages/php/shopware/composer.lock",
      "packages/php/shopware/src/OpenReceive/Runtime.php",
      "packages/php/wordpress/composer.json",
      "packages/php/wordpress/composer.lock",
      "packages/php/wordpress/openreceive.php",
      "packages/php/wordpress/readme.txt",
      "packages/php/paymenter/composer.json",
      "packages/php/paymenter/composer.lock",
      "packages/php/paymenter/Support/Runtime.php",
      "packages/php/fossbilling/composer.json",
      "packages/php/fossbilling/composer.lock",
      "packages/php/fossbilling/src/modules/Openreceive/Support/Runtime.php",
      "packages/php/fossbilling/src/modules/Openreceive/manifest.json",
      "packages/php/prestashop/composer.json",
      "packages/php/prestashop/composer.lock",
      "packages/php/prestashop/openreceive/src/Runtime.php",
      "packages/php/prestashop/openreceive/openreceive.php",
      "packages/php/thirtybees/composer.json",
      "packages/php/thirtybees/composer.lock",
      "packages/php/thirtybees/openreceive/src/Runtime.php",
      "packages/php/thirtybees/openreceive/openreceive.php",
      "packages/php/litecart/composer.json",
      "packages/php/litecart/composer.lock",
      "packages/php/litecart/public_html/ext/openreceive/src/Runtime.php",
      "packages/php/litecart/public_html/includes/modules/jobs/job_openreceive.inc.php",
      "packages/php/litecart/public_html/includes/modules/payment/pm_openreceive.inc.php",
      "packages/php/hikashop/composer.json",
      "packages/php/hikashop/composer.lock",
      "packages/php/hikashop/plg_hikashoppayment_openreceive/src/Runtime.php",
      "packages/php/hikashop/pkg_openreceive.xml",
      "packages/php/hikashop/plg_hikashoppayment_openreceive/openreceive.xml",
      "packages/php/hikashop/plg_console_openreceive/openreceive.xml",
      "packages/php/grav/composer.json",
      "packages/php/grav/composer.lock",
      "packages/php/grav/openreceive/src/Runtime.php",
      "packages/php/grav/openreceive/blueprints.yaml",
      "packages/php/magento/composer.json",
      "packages/php/magento/composer.lock",
      "packages/php/magento/Model/Runtime.php",
      "packages/python/odoo/payment_openreceive/__manifest__.py",
      "packages/python/odoo/payment_openreceive/static/description/index.html",
      "packages/python/odoo/README.md",
      NOPCOMMERCE_PLUGIN_JSON,
      NOPCOMMERCE_PLUGIN_CSPROJ,
      "CHANGELOG.md",
      "docs/internal/release-process.md",
      "docs/guides/quickstart-woocommerce.md",
      "docs/guides/quickstart-edd.md",
      "docs/guides/quickstart-paymenter.md",
      "docs/guides/quickstart-fossbilling.md",
      "docs/guides/quickstart-prestashop.md",
      "docs/guides/quickstart-thirtybees.md",
      "docs/guides/quickstart-litecart.md",
      "docs/guides/quickstart-hikashop.md",
      "docs/guides/quickstart-grav.md",
      "docs/guides/quickstart-odoo.md",
      "package-lock.json",
    ]
      .filter((file, index, all) => all.indexOf(file) === index)
      .sort(),
  };
}

function printPrepareDryRun(result) {
  console.log(
    `Would prepare OpenReceive npm release: ${result.currentVersion} -> ${result.targetVersion}`,
  );
  console.log("Files that may change:");
  for (const file of result.files) console.log(`- ${file}`);
}

async function buildPublicTarballs(root, targetVersion, args) {
  const outDir = releaseOutDir(root, targetVersion, args);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const workspace = createPackageBuildWorkspace({ root, outDir });
  const result = await buildPackageTarballs({
    root,
    packages: publicPackages(root),
    workspace,
    log: (message) => console.error(message),
  });
  return {
    outDir,
    ...result,
  };
}

function assertVersionsReady(root, targetVersion) {
  const rootPackage = readRootPackage(root);
  assert.equal(rootPackage.version, targetVersion, `root package version must be ${targetVersion}`);

  for (const { manifest } of discoverWorkspacePackages({ root })) {
    assert.equal(
      manifest.version,
      targetVersion,
      `${manifest.name}: version must be ${targetVersion}`,
    );
    const dependencies = manifest.dependencies === undefined ? {} : manifest.dependencies;
    for (const [dependency, version] of Object.entries(dependencies)) {
      if (dependency.startsWith("@openreceive/")) {
        assert.equal(
          version,
          targetVersion,
          `${manifest.name}: ${dependency} must be ${targetVersion}`,
        );
      }
    }
  }
}

/**
 * Whether npm already holds this version. A published version can never be
 * replaced, so publish skips it and goes on with the rest: a re-run after a
 * partial publish, and a new package whose first version went up by hand so
 * it could get a trusted publisher (docs/internal/release-process.md).
 */
export async function isPublished(packageName, version, root) {
  try {
    const output = await runNpm(
      ["view", `${packageName}@${version}`, "version", "--json"],
      root,
      path.join(root, ".release/npm-cache"),
    );
    return output.trim().replace(/^"|"$/g, "") === version;
  } catch (error) {
    if (error.message.includes("E404") || error.message.includes("404 Not Found")) return false;
    throw error;
  }
}

function publishArchive(args, root, cacheDir) {
  // Preserve npm's terminal output and authentication prompts while independent
  // uploads overlap. Do not echo arguments containing an optional OTP on error.
  return new Promise((resolve, reject) => {
    const child = spawn("npm", args, { cwd: root, env: npmEnv(cacheDir), stdio: "inherit" });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (code === 0) resolve();
      else
        reject(new Error(`npm publish failed (${signal ?? code}) for ${path.basename(args[1])}`));
    });
  });
}

export async function publishTarballs(root, tarballs, args, input = {}) {
  const tag = String(args.tag ?? "latest");
  const publishArgs = [];
  if (args.otp !== undefined) publishArgs.push("--otp", String(args.otp));
  if (args["dry-run"] === true) publishArgs.push("--dry-run");

  // Dependencies become available before their consumers. Independent leaves
  // publish concurrently; a failed publish stops scheduling further packages.
  const packages = input.packages ?? publicPackages(root);
  // Already on npm: done, so its dependents still wait for it and then go.
  const skip = input.skip ?? new Set();
  const byName = new Map(tarballs.map((item) => [item.name, item.tarball]));
  for (const { name } of tarballs) {
    assert(PUBLIC_PACKAGE_SET.has(name), `${name}: refusing to publish non-public package`);
  }
  assert.equal(byName.size, packages.length, "Release tarball set must match public packages");
  for (const {
    manifest: { name },
  } of packages) {
    assert(PUBLIC_PACKAGE_SET.has(name), `${name}: refusing to publish non-public package`);
    assert(byName.has(name), `${name}: release tarball is missing`);
  }
  await runPackageTasks(
    packages,
    async (pkg) => {
      const name = pkg.manifest.name;
      if (skip.has(name)) {
        console.error(`skipping ${name}: this version is already on npm`);
        return;
      }
      const tarball = byName.get(name);
      const argsForPackage = [
        "publish",
        tarball,
        "--access",
        "public",
        "--tag",
        tag,
        ...publishArgs,
      ];
      console.error(`publishing ${name} from ${path.relative(root, tarball)}`);
      // No package lifecycle scripts should rebuild an already tested archive.
      await (input.runNpm ?? publishArchive)(
        [...argsForPackage, "--ignore-scripts"],
        root,
        path.join(root, ".release/npm-cache"),
      );
      console.error(`published ${name}${args["dry-run"] ? " (dry-run)" : ""}`);
    },
    input.jobs,
  );
}

async function main() {
  const [command, ...argv] = process.argv.slice(2);
  if (!command || command === "help" || command === "--help") {
    console.log(usage());
    return;
  }

  const args = parseArgs(argv);
  const root = rootFromArgs(args);
  const rootPackage = readRootPackage(root);
  assertSemver(rootPackage.version, "root package version");
  const targetVersion = resolveTargetVersion(
    rootPackage.version,
    args.version ?? (command === "publish" ? rootPackage.version : undefined),
  );

  if (command === "plan") {
    printPlan(releasePlan(root, targetVersion, args), args);
    return;
  }

  if (command === "prepare") {
    assertCleanWorktree(root, args, "release:prepare");
    if (args["dry-run"] === true) {
      printPrepareDryRun(dryRunPrepare(root, targetVersion));
      return;
    }
    const changed = updateVersions(root, targetVersion);
    console.log(`Prepared OpenReceive npm release ${targetVersion}.`);
    console.log("Changed files:");
    for (const file of changed) console.log(`- ${file}`);
    console.log("Next: npm run test:ci");
    return;
  }

  if (command === "stamp") {
    // Date the current version's changelog headings just before tagging a
    // release; prepare opens a fresh "- Unreleased" section on the next bump.
    // Stamping is the last step before the tag, so it is where the live wallet
    // gate is enforced: no date goes on a release whose source has not talked
    // to a real wallet.
    const skipReason = args["skip-live-gate"];
    if (typeof skipReason === "string" && skipReason.trim().length >= 10) {
      console.warn(
        `WARNING: stamping ${targetVersion} WITHOUT the live wallet gate. Reason given: ${skipReason.trim()}`,
      );
      console.warn("Say so in the release notes, with the reason.");
    } else {
      assert(
        skipReason === undefined,
        "--skip-live-gate needs the reason in words (at least 10 characters); it goes in the release notes.",
      );
      const problem = liveGateProblem(root, targetVersion);
      assert(
        problem === null,
        `Cannot stamp ${targetVersion}: ${problem} Run \`${LIVE_GATE_COMMAND}\` (it needs NWC_URI and Docker), then stamp again.`,
      );
      console.log(`Live wallet gate: passed for ${targetVersion} on this source.`);
    }
    const stampDate = new Date().toISOString().slice(0, 10);
    const changelogPaths = [
      path.join(root, "CHANGELOG.md"),
      ...GEM_NAMES.map((name) => path.join(gemDir(root, name), "CHANGELOG.md")),
      ...packageChangelogPaths(root),
    ];
    const stamped = [];
    for (const changelogPath of changelogPaths) {
      if (!existsSync(changelogPath)) continue;
      const source = readFileSync(changelogPath, "utf8");
      const updated = source.replace(
        new RegExp(`^## ${escapeRegExp(targetVersion)} - Unreleased$`, "m"),
        `## ${targetVersion} - ${stampDate}`,
      );
      if (updated !== source) {
        writeFileSync(changelogPath, updated);
        stamped.push(path.relative(root, changelogPath));
      }
    }
    console.log(`Stamped ${stamped.length} changelog(s) with ${targetVersion} - ${stampDate}.`);
    for (const file of stamped) console.log(`- ${file}`);
    return;
  }

  if (command === "publish") {
    assertCleanWorktree(root, args, "release:publish");
    assertVersionsReady(root, targetVersion);
    // Dry-run is a fast preview and skips the suite, matching gem-release's
    // dry-run; the REAL publish runs test:ci unless --skip-tests is passed
    // deliberately or CI already ran every step of it on this exact commit
    // (see greenReleaseGateRuns).
    if (args["dry-run"] === true) {
      console.error("dry-run: skipping `npm run test:ci` — a real release:publish runs it first.");
    } else if (args["skip-tests"] === true) {
      console.error("--skip-tests: skipping `npm run test:ci`.");
    } else {
      const green = greenReleaseGateRuns(root);
      if (green === undefined) {
        run("npm", ["run", "test:ci"], root, { stdio: "inherit" });
        run("npm", ["run", "test:btcpay:latest"], root, { stdio: "inherit" });
      } else {
        console.error(
          "Skipping `npm run test:ci`: every step of it already passed on this commit in",
        );
        for (const entry of green) console.error(`- ${entry.workflowName}: ${entry.url}`);
      }
    }
    const onNpm = await runPackageTasks(
      PUBLIC_PACKAGE_NAMES.map((name) => ({ manifest: { name } })),
      async (pkg) =>
        (await isPublished(pkg.manifest.name, targetVersion, root)) ? pkg.manifest.name : null,
    );
    const published = new Set(onNpm.filter((name) => name !== null));
    if (published.size === PUBLIC_PACKAGE_NAMES.length) {
      console.log(
        `Every public package is already on npm at ${targetVersion}; nothing to publish.`,
      );
      return;
    }
    for (const name of published) console.error(`${name}@${targetVersion} is already on npm`);
    const result = await buildPublicTarballs(root, targetVersion, args);
    smokePackageTarballs(result, root);
    await publishTarballs(root, result.tarballs, args, { skip: published });
    console.log(
      `${args["dry-run"] ? "Dry-run checked" : "Published"} ${result.tarballs.length} package(s) for ${targetVersion}.`,
    );
    return;
  }

  throw new Error(`Unknown release command: ${command}\n${usage()}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
