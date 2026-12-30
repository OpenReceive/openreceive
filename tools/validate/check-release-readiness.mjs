#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { OPENRECEIVE_PUBLIC_PACKAGE_NAMES } from "../package/public-packages.mjs";
import {
  composerConstraint,
  PHP_ENGINE_DIR,
  PHP_VERSION_FILE,
  readAdapterConstraints,
  readPhpVersion,
} from "../release/composer-release.mjs";
import { DOTNET_PLUGIN_CSPROJ, readDotnetPluginVersion } from "../release/dotnet-plugin.mjs";
import { GEM_NAMES, gemDir, readGemVersion } from "../release/gem-release.mjs";
import { dotnetPackageVersionFindings } from "../release/nuget-release.mjs";
import {
  NOPCOMMERCE_PLUGIN_CSPROJ,
  NOPCOMMERCE_PLUGIN_JSON,
  readNopCommerceVersions,
} from "../release/nopcommerce-plugin.mjs";
import {
  PYTHON_PACKAGE_DIR,
  PYTHON_VERSION_FILE,
  pep440Version,
  readPythonVersion,
} from "../release/pypi-release.mjs";

const root = process.cwd();
const packageRoot = path.join(root, "packages/js");
const findings = [];

function fail(message) {
  findings.push(message);
}

function expect(condition, message) {
  if (!condition) fail(message);
}

function read(relativePath) {
  return readFileSync(path.join(root, relativePath), "utf8");
}

function readJson(relativePath) {
  try {
    return JSON.parse(read(relativePath));
  } catch (error) {
    fail(`${relativePath}: ${error.message}`);
    return {};
  }
}

function workspacePackages() {
  return readdirSync(packageRoot)
    .map((entry) => path.join(packageRoot, entry))
    .filter((entryPath) => statSync(entryPath).isDirectory())
    .map((entryPath) => {
      const relativePath = path.relative(root, path.join(entryPath, "package.json"));
      return {
        relativePath,
        manifest: readJson(relativePath),
      };
    })
    .filter(
      ({ manifest }) =>
        manifest.name === "openreceive" || manifest.name?.startsWith("@openreceive/"),
    )
    .sort((left, right) => left.manifest.name.localeCompare(right.manifest.name));
}

// The openreceive CLI package ships a bin and no library surface at all.
function isBinOnlyPackage(manifest) {
  return (
    typeof manifest.bin === "object" &&
    manifest.exports === undefined &&
    manifest.main === undefined &&
    manifest.types === undefined
  );
}

function hasRootExport(manifest) {
  const rootExport = manifest.exports?.["."];
  if (typeof rootExport === "string") return true;
  if (rootExport === null || typeof rootExport !== "object" || Array.isArray(rootExport))
    return false;
  return (
    typeof rootExport.import === "string" ||
    typeof rootExport.require === "string" ||
    // Angular Package Format (ng-packagr) maps use the `default` condition.
    typeof rootExport.default === "string"
  );
}

const rootPackage = readJson("package.json");
const packages = workspacePackages();
const changelog = read("CHANGELOG.md");
const releaseDocsPath = "docs/internal/release-process.md";
const releaseDocs = read(releaseDocsPath);
expect(
  rootPackage.scripts?.["release:artifacts"] === "node tools/release/github-artifacts.mjs",
  "package.json: missing complete GitHub artifact gate",
);
const publicPackages = new Set(OPENRECEIVE_PUBLIC_PACKAGE_NAMES);
const releaseVersion = rootPackage.version;

expect(
  rootPackage.name === "openreceive-workspace",
  "package.json: root package name must be openreceive-workspace",
);
expect(
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)/.test(releaseVersion),
  "package.json: root version must be semver",
);
expect(
  rootPackage.private === true,
  "package.json: root package must stay private before explicit publishing approval",
);
const testCi = rootPackage.scripts?.["test:ci"] ?? "";
const testCiRelease = rootPackage.scripts?.["test:ci:release"] ?? "";
const parallelLanes = testCiRelease
  .split(" && ")
  .filter((command) => command.startsWith("node tools/ci/parallel.mjs "))
  .flatMap((command) => command.trim().split(/\s+/).slice(2));
const testCiArtifacts = parallelLanes.includes("test:ci:artifacts")
  ? (rootPackage.scripts?.["test:ci:artifacts"] ?? "")
  : "";
expect(
  testCi.includes("npm run check:release") ||
    (testCi.includes("npm run test:ci:release") &&
      [testCiRelease, testCiArtifacts].some((command) =>
        command.includes("npm run check:release"),
      )),
  "package.json: test:ci must include check:release",
);
expect(
  rootPackage.scripts?.["check:release"] === "node tools/validate/check-release-readiness.mjs",
  "package.json: missing check:release script",
);
// No package allowlist: the runner discovers every JS workspace and builds
// its dependency graph, so elements' own build (which ends in the standalone
// bundle) runs after every package it inlines.
expect(
  rootPackage.scripts?.["build:packages"] === "node tools/package/build-workspaces.mjs",
  "package.json: build:packages must build every workspace in dependency order",
);
expect(
  rootPackage.scripts?.["build:standalone"] ===
    "node tools/package/build-workspaces.mjs @openreceive/elements",
  "package.json: build:standalone must build the elements dependency closure",
);
// The standalone checkout ships IN the elements npm tarball. The release packs
// right after `npm run build -w @openreceive/elements`, whose `tsup --clean`
// empties dist/, so the standalone step has to be the end of that same script.
expect(
  readJson("packages/js/elements/package.json").scripts?.build?.endsWith(
    "&& node ../../../tools/package/build-standalone-elements.mjs",
  ),
  "packages/js/elements/package.json: build must end with the standalone checkout step",
);

expect(
  rootPackage.scripts?.["test:package-smoke"],
  "package.json: release gate must keep package smoke script",
);
expect(
  rootPackage.scripts?.["release:plan"] === "node tools/release/npm-release.mjs plan",
  "package.json: missing release:plan script",
);
expect(
  rootPackage.scripts?.["release:prepare"] === "node tools/release/npm-release.mjs prepare",
  "package.json: missing release:prepare script",
);
expect(
  rootPackage.scripts?.["release:publish"] === "node tools/release/npm-release.mjs publish",
  "package.json: missing release:publish script",
);

for (const { relativePath, manifest } of packages) {
  expect(
    manifest.version === releaseVersion,
    `${relativePath}: package version must match ${releaseVersion}`,
  );
  if (publicPackages.has(manifest.name)) {
    expect(manifest.private !== true, `${relativePath}: public package must not be private`);
  } else {
    expect(manifest.private === true, `${relativePath}: private package must stay private`);
  }
  expect(
    hasRootExport(manifest) || isBinOnlyPackage(manifest),
    `${relativePath}: package must expose a root export (or be bin-only)`,
  );

  // npm-page completeness: these fields are what the registry renders, and a
  // publish without them ships a bare listing that cannot be amended for that
  // version.
  const packageDir = path.dirname(relativePath);
  expect(
    typeof manifest.description === "string" && manifest.description.length > 0,
    `${relativePath}: missing description`,
  );
  expect(
    manifest.author === "OpenReceive <info@openreceive.org>",
    `${relativePath}: author must be OpenReceive <info@openreceive.org>`,
  );
  expect(
    manifest.bugs?.url === "https://github.com/openreceive/openreceive/issues",
    `${relativePath}: missing bugs.url`,
  );
  if (publicPackages.has(manifest.name)) {
    expect(
      Array.isArray(manifest.keywords) && manifest.keywords.length > 0,
      `${relativePath}: missing keywords`,
    );
    expect(typeof manifest.engines?.node === "string", `${relativePath}: missing engines.node`);
    expect(
      manifest.publishConfig?.access === "public",
      `${relativePath}: publishConfig.access must be "public"`,
    );
    expect(
      manifest.scripts?.build === undefined || typeof manifest.scripts?.prepack === "string",
      `${relativePath}: a package with a build script must also build on prepack`,
    );
    expect(
      manifest.repository?.url === "git+https://github.com/OpenReceive/openreceive.git",
      `${relativePath}: repository.url must be git+https://github.com/OpenReceive/openreceive.git`,
    );
    for (const requiredFile of [
      "README.md",
      "LICENSE",
      ...(manifest.name === "@openreceive/node"
        ? ["skills/integrate-openreceive/SKILL.md", "skills/debug-openreceive-payment/SKILL.md"]
        : []),
    ]) {
      expect(
        existsSync(path.join(root, packageDir, requiredFile)),
        `${packageDir}: missing ${requiredFile}`,
      );
    }
  }
}

// BTCPay releases independently; validate its version without requiring workspace alignment.
{
  const pluginVersion = readDotnetPluginVersion(root);
  expect(pluginVersion !== undefined, `${DOTNET_PLUGIN_CSPROJ}: missing <Version>`);
  expect(
    /^\d+\.\d+\.\d+(?:\.\d+)?$/.test(pluginVersion ?? ""),
    `${DOTNET_PLUGIN_CSPROJ}: plugin version must be a numeric System.Version`,
  );
}

// The NuGet packages (OpenReceive, OpenReceive.AspNetCore) release in lockstep:
// release:prepare moves each csproj's <Version>.
for (const finding of dotnetPackageVersionFindings(root, releaseVersion)) fail(finding);

// Ruby gems release in lockstep with the npm workspace version.
for (const gemName of GEM_NAMES) {
  const gemRoot = gemDir(root, gemName);
  const gemPath = path.relative(root, gemRoot);
  let gemVersion;
  try {
    gemVersion = readGemVersion(root, gemName);
  } catch (error) {
    fail(`${gemPath}: ${error.message}`);
    continue;
  }
  expect(
    gemVersion === releaseVersion,
    `${gemPath}: gem version ${gemVersion} must match ${releaseVersion} (run npm run release:prepare)`,
  );
  for (const requiredFile of [
    `${gemName}.gemspec`,
    "Gemfile",
    "Rakefile",
    "README.md",
    "CHANGELOG.md",
    "LICENSE",
    ...(gemName === "openreceive"
      ? ["skills/integrate-openreceive/SKILL.md", "skills/debug-openreceive-payment/SKILL.md"]
      : []),
  ]) {
    expect(existsSync(path.join(gemRoot, requiredFile)), `${gemPath}: missing ${requiredFile}`);
  }
  const gemChangelogPath = path.join(gemRoot, "CHANGELOG.md");
  if (existsSync(gemChangelogPath)) {
    const gemChangelog = readFileSync(gemChangelogPath, "utf8");
    expect(
      new RegExp(
        `^## ${releaseVersion.replace(/\./g, "\\.")} - (Unreleased|\\d{4}-\\d{2}-\\d{2})$`,
        "m",
      ).test(gemChangelog),
      `${gemPath}/CHANGELOG.md: missing ${releaseVersion} section`,
    );
  }
}

// The PyPI distribution releases in lockstep too, spelled PEP 440.
{
  const pythonVersion = readPythonVersion(root);
  expect(pythonVersion !== undefined, `${PYTHON_VERSION_FILE}: missing __version__`);
  expect(
    pythonVersion === pep440Version(releaseVersion),
    `${PYTHON_VERSION_FILE}: __version__ ${pythonVersion} must be ${pep440Version(releaseVersion)} (run npm run release:prepare)`,
  );
  for (const requiredFile of [
    "pyproject.toml",
    "uv.lock",
    "README.md",
    "LICENSE",
    "src/openreceive/skills/integrate-openreceive/SKILL.md",
    "src/openreceive/skills/debug-openreceive-payment/SKILL.md",
  ]) {
    expect(
      existsSync(path.join(root, PYTHON_PACKAGE_DIR, requiredFile)),
      `${PYTHON_PACKAGE_DIR}: missing ${requiredFile}`,
    );
  }
  expect(
    rootPackage.scripts?.["release:pypi:build"] === "node tools/release/pypi-release.mjs build",
    "package.json: missing release:pypi:build script",
  );
  expect(
    testCiRelease.includes("npm run test:python") || parallelLanes.includes("test:python"),
    "package.json: test:ci:release must run the Python engine suite (test:python)",
  );
}

// The Composer packages release in lockstep too: OpenReceive\Version::VERSION is
// the engine's version (composer.json carries none; Packagist tags), and the
// Laravel adapter pins the engine to the `~X.Y.Z` lockstep constraint. Both are
// written by release:prepare.
{
  const phpVersion = readPhpVersion(root);
  expect(phpVersion !== undefined, `${PHP_VERSION_FILE}: missing Version::VERSION`);
  expect(
    phpVersion === releaseVersion,
    `${PHP_VERSION_FILE}: VERSION ${phpVersion} must match ${releaseVersion} (run npm run release:prepare)`,
  );
  const engineManifest = readJson(path.join(PHP_ENGINE_DIR, "composer.json"));
  const wordpressManifest = readJson("packages/php/wordpress/composer.json");
  expect(
    wordpressManifest.require["openreceive/openreceive"] === composerConstraint(releaseVersion),
    "WordPress engine constraint must match the workspace release",
  );
  const paymenterManifest = readJson("packages/php/paymenter/composer.json");
  expect(
    paymenterManifest.require["openreceive/openreceive"] === composerConstraint(releaseVersion),
    "Paymenter engine constraint must match the workspace release",
  );
  expect(
    readFileSync(path.join(root, "packages/php/paymenter/Support/Runtime.php"), "utf8").includes(
      `const VERSION = '${releaseVersion}';`,
    ),
    "Paymenter Runtime::VERSION must match the workspace release",
  );
  const fossbillingManifest = readJson("packages/php/fossbilling/composer.json");
  expect(
    fossbillingManifest.require["openreceive/openreceive"] === composerConstraint(releaseVersion),
    "FOSSBilling engine constraint must match the workspace release",
  );
  expect(
    readFileSync(
      path.join(root, "packages/php/fossbilling/src/modules/Openreceive/Support/Runtime.php"),
      "utf8",
    ).includes(`const VERSION = '${releaseVersion}';`),
    "FOSSBilling Runtime::VERSION must match the workspace release",
  );
  expect(
    readJson("packages/php/fossbilling/src/modules/Openreceive/manifest.json").version ===
      releaseVersion,
    "FOSSBilling module manifest version must match the workspace release",
  );
  const prestashopManifest = readJson("packages/php/prestashop/composer.json");
  expect(
    prestashopManifest.require["openreceive/openreceive"] === composerConstraint(releaseVersion),
    "PrestaShop engine constraint must match the workspace release",
  );
  expect(
    readFileSync(
      path.join(root, "packages/php/prestashop/openreceive/src/Runtime.php"),
      "utf8",
    ).includes(`const VERSION = '${releaseVersion}';`),
    "PrestaShop Runtime::VERSION must match the workspace release",
  );
  expect(
    readFileSync(
      path.join(root, "packages/php/prestashop/openreceive/openreceive.php"),
      "utf8",
    ).includes(`$this->version = '${releaseVersion}';`),
    "PrestaShop module version must match the workspace release",
  );
  const thirtybeesManifest = readJson("packages/php/thirtybees/composer.json");
  expect(
    thirtybeesManifest.require["openreceive/openreceive"] === composerConstraint(releaseVersion),
    "thirty bees engine constraint must match the workspace release",
  );
  expect(
    readFileSync(
      path.join(root, "packages/php/thirtybees/openreceive/src/Runtime.php"),
      "utf8",
    ).includes(`const VERSION = '${releaseVersion}';`),
    "thirty bees Runtime::VERSION must match the workspace release",
  );
  expect(
    readFileSync(
      path.join(root, "packages/php/thirtybees/openreceive/openreceive.php"),
      "utf8",
    ).includes(`$this->version = '${releaseVersion}';`),
    "thirty bees module version must match the workspace release",
  );
  const litecartManifest = readJson("packages/php/litecart/composer.json");
  expect(
    litecartManifest.require["openreceive/openreceive"] === composerConstraint(releaseVersion),
    "LiteCart engine constraint must match the workspace release",
  );
  for (const [file, declaration] of [
    ["ext/openreceive/src/Runtime.php", `const VERSION = '${releaseVersion}';`],
    ["includes/modules/payment/pm_openreceive.inc.php", `$version = '${releaseVersion}';`],
    ["includes/modules/jobs/job_openreceive.inc.php", `$version = '${releaseVersion}';`],
  ]) {
    expect(
      readFileSync(path.join(root, "packages/php/litecart/public_html", file), "utf8").includes(
        declaration,
      ),
      `LiteCart ${file} version must match the workspace release`,
    );
  }
  const gravManifest = readJson("packages/php/grav/composer.json");
  expect(
    gravManifest.require["openreceive/openreceive"] === composerConstraint(releaseVersion),
    "Grav engine constraint must match the workspace release",
  );
  expect(
    readFileSync(path.join(root, "packages/php/grav/openreceive/src/Runtime.php"), "utf8").includes(
      `const VERSION = '${releaseVersion}';`,
    ),
    "Grav Runtime::VERSION must match the workspace release",
  );
  expect(
    readFileSync(path.join(root, "packages/php/grav/openreceive/blueprints.yaml"), "utf8").includes(
      `\nversion: ${releaseVersion}\n`,
    ),
    "Grav plugin version must match the workspace release",
  );
  const magentoManifest = readJson("packages/php/magento/composer.json");
  expect(
    magentoManifest.require["openreceive/openreceive"] === composerConstraint(releaseVersion),
    "Magento engine constraint must match the workspace release",
  );
  expect(
    readFileSync(path.join(root, "packages/php/magento/Model/Runtime.php"), "utf8").includes(
      `const VERSION = '${releaseVersion}';`,
    ),
    "Magento Runtime::VERSION must match the workspace release",
  );
  const shopwareManifest = readJson("packages/php/shopware/composer.json");
  expect(
    shopwareManifest.version === releaseVersion,
    "Shopware plugin composer.json version must match the workspace release",
  );
  expect(
    readFileSync(
      path.join(root, "packages/php/shopware/src/OpenReceive/Runtime.php"),
      "utf8",
    ).includes(`const VERSION = '${releaseVersion}';`),
    "Shopware Runtime::VERSION must match the workspace release",
  );
  const hikashopManifest = readJson("packages/php/hikashop/composer.json");
  expect(
    hikashopManifest.require["openreceive/openreceive"] === composerConstraint(releaseVersion),
    "HikaShop engine constraint must match the workspace release",
  );
  expect(
    readFileSync(
      path.join(root, "packages/php/hikashop/plg_hikashoppayment_openreceive/src/Runtime.php"),
      "utf8",
    ).includes(`const VERSION = '${releaseVersion}';`),
    "HikaShop Runtime::VERSION must match the workspace release",
  );
  for (const manifest of [
    "pkg_openreceive.xml",
    "plg_hikashoppayment_openreceive/openreceive.xml",
    "plg_console_openreceive/openreceive.xml",
  ]) {
    expect(
      readFileSync(path.join(root, "packages/php/hikashop", manifest), "utf8").includes(
        `<version>${releaseVersion}</version>`,
      ),
      `HikaShop ${manifest} version must match the workspace release`,
    );
  }
  expect(
    readFileSync(
      path.join(root, "packages/python/odoo/payment_openreceive/__manifest__.py"),
      "utf8",
    ).includes(`"version": "${releaseVersion.split("-")[0]}"`),
    "Odoo module manifest version must match the workspace release",
  );
  // The nopCommerce plugin ships in the general release (unlike the BTCPay plugin).
  const nopCommerce = readNopCommerceVersions(root);
  expect(
    nopCommerce.pluginJson === releaseVersion,
    `${NOPCOMMERCE_PLUGIN_JSON}: Version must match the workspace release`,
  );
  expect(
    nopCommerce.csproj === releaseVersion,
    `${NOPCOMMERCE_PLUGIN_CSPROJ}: <Version> must match the workspace release`,
  );
  const wordpressHeader = readFileSync(
    path.join(root, "packages/php/wordpress/openreceive.php"),
    "utf8",
  );
  expect(
    wordpressHeader.includes(`Version: ${releaseVersion}\n`) &&
      wordpressHeader.includes(`'OPENRECEIVE_PLUGIN_VERSION', '${releaseVersion}'`),
    "WordPress plugin version must match the workspace release",
  );
  expect(
    engineManifest.name === "openreceive/openreceive",
    `${PHP_ENGINE_DIR}/composer.json: name must be openreceive/openreceive`,
  );
  expect(
    engineManifest.version === undefined,
    `${PHP_ENGINE_DIR}/composer.json: must not carry a version field (Packagist versions from tags)`,
  );
  for (const requiredFile of [
    "composer.json",
    "README.md",
    "LICENSE",
    "skills/integrate-openreceive/SKILL.md",
    "skills/debug-openreceive-payment/SKILL.md",
  ]) {
    expect(
      existsSync(path.join(root, PHP_ENGINE_DIR, requiredFile)),
      `${PHP_ENGINE_DIR}: missing ${requiredFile}`,
    );
  }
  // Each framework adapter (Laravel, Symfony) is checked once it exists in the tree.
  for (const { file, constraint } of readAdapterConstraints(root)) {
    expect(
      constraint === composerConstraint(releaseVersion),
      `${file}: openreceive/openreceive must be ${composerConstraint(releaseVersion)}, got ${constraint} (run npm run release:prepare)`,
    );
  }
  expect(
    rootPackage.scripts?.["release:composer:build"] ===
      "node tools/release/composer-release.mjs build",
    "package.json: missing release:composer:build script",
  );
  expect(
    testCiRelease.includes("npm run test:php") || parallelLanes.includes("test:php"),
    "package.json: test:ci:release must run the PHP engine suite (test:php)",
  );
}

expect(/^# Changelog/m.test(changelog), "CHANGELOG.md: missing top-level heading");
// The section stays "- Unreleased" until `npm run release:stamp` dates it at
// release time; both forms are release-ready.
expect(
  new RegExp(
    `^## ${releaseVersion.replace(/\./g, "\\.")} - (Unreleased|\\d{4}-\\d{2}-\\d{2})$`,
    "m",
  ).test(changelog),
  `CHANGELOG.md: missing ${releaseVersion} section`,
);
// Structural checks only: pinning literal changelog prose broke release
// checks whenever an entry was reworded for no release-safety reason.

// A package that keeps its own CHANGELOG.md must ship it and carry the release
// section, as the gem changelogs do.
for (const { relativePath, manifest } of packages) {
  const packageChangelog = path.join(path.dirname(relativePath), "CHANGELOG.md");
  if (!existsSync(path.join(root, packageChangelog))) continue;
  expect(
    manifest.files?.includes("CHANGELOG.md"),
    `${relativePath}: files must include CHANGELOG.md`,
  );
  expect(
    new RegExp(
      `^## ${releaseVersion.replace(/\./g, "\\.")} - (Unreleased|\\d{4}-\\d{2}-\\d{2})$`,
      "m",
    ).test(read(packageChangelog)),
    `${packageChangelog}: missing ${releaseVersion} section`,
  );
}

// The Shopware Store reads the plugin's two changelogs, and its ZIP build
// refuses to run without a "# <version>" entry in each. Catch that here, before
// the tag, instead of at asset time.
for (const name of ["CHANGELOG.md", "CHANGELOG_de-DE.md"]) {
  const shopwareChangelog = `packages/php/shopware/${name}`;
  expect(
    new RegExp(`^# ${releaseVersion.replace(/\./g, "\\.")}$`, "m").test(read(shopwareChangelog)),
    `${shopwareChangelog}: missing a "# ${releaseVersion}" entry (written by hand)`,
  );
}

for (const { manifest } of packages) {
  expect(
    releaseDocs.includes(`\`${manifest.name}\``),
    `${releaseDocsPath}: missing ${manifest.name}`,
  );
}
// A starter installs from npm, and a 0.x caret range never crosses a minor
// version: a starter left at ^0.4.19 deploys 0.4 forever. Every caret range
// on an @openreceive package must include the release.
{
  const [, releaseMinor, releasePatch] = releaseVersion.split(".").map(Number);
  for (const entry of readdirSync(path.join(root, "examples"), { withFileTypes: true })) {
    const manifestPath = `examples/${entry.name}/package.json`;
    if (!entry.isDirectory() || !existsSync(path.join(root, manifestPath))) continue;
    const manifest = readJson(manifestPath);
    for (const [name, spec] of Object.entries({
      ...manifest.dependencies,
      ...manifest.devDependencies,
    })) {
      const caret = name.startsWith("@openreceive/") && /^\^0\.(\d+)\.(\d+)$/.exec(spec);
      if (!caret) continue;
      expect(
        Number(caret[1]) === releaseMinor && Number(caret[2]) <= releasePatch,
        `${manifestPath}: ${name} ${spec} does not install ${releaseVersion}`,
      );
    }
  }
}

// A package README is read on a registry page, in a plugin ZIP or in a split
// repository, where this repository's other folders do not exist: a link to
// `../../docs/…` or to `CHANGELOG.md` leads nowhere there. Every link and image
// in one is a full URL. The READMEs below are read only where a relative link
// still resolves.
const READMES_WITH_RELATIVE_LINKS = [
  // pkg.go.dev rewrites a relative link to the module's folder at its tag.
  /^packages\/go\//,
  // The folder's index: no package carries it.
  /^packages\/dotnet\/README\.md$/,
  // A private package, never published.
  /^packages\/js\/testkit\/README\.md$/,
];
for (const readme of execFileSync("git", ["ls-files", "--", "packages/**/README.md"], {
  cwd: root,
  encoding: "utf8",
})
  .split("\n")
  .filter((file) => file !== "" && !READMES_WITH_RELATIVE_LINKS.some((rule) => rule.test(file)))) {
  const text = read(readme);
  const targets = [
    ...[...text.matchAll(/\]\(\s*<?([^)\s>]+)/g)].map((match) => match[1]),
    ...[...text.matchAll(/^\[[^\]]+\]:\s*(\S+)/gm)].map((match) => match[1]),
  ];
  for (const target of targets) {
    expect(
      /^(https?:|mailto:|#)/.test(target),
      `${readme}: link ${target} is relative; a published README needs the full URL`,
    );
  }
}

for (const phrase of [
  "npm run test:ci",
  "npm run release:artifacts -- check",
  "npm run release:artifacts -- github",
  "Changelog updated.",
  "Agent skills describe the current public API.",
  "npm run generate:skills",
  "Public package manifests are public while testkit stays private.",
  "Package versions match the intended tag.",
  "Workflow safety validation passes through `npm run check:workflows`.",
  "Package artifact dry run passes through `npm run build:packages`.",
  ".github/workflows/release.yml",
  ".github/workflows/publish-npm.yml",
  ".github/workflows/publish-gems.yml",
  ".github/workflows/publish-pypi.yml",
  ".github/workflows/publish-nuget.yml",
  "The live wallet gate passes through `npm run test:live:gate`, and `release:stamp` found its record.",
  "Do not publish",
]) {
  expect(releaseDocs.includes(phrase), `${releaseDocsPath}: missing ${phrase}`);
}

if (findings.length > 0) {
  console.error("Release readiness validation failed:");
  for (const finding of findings) console.error(`- ${finding}`);
  process.exit(1);
}

console.log(`Release readiness validation passed for ${packages.length} package(s).`);
