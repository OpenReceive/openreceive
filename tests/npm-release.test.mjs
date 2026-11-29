import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  NOPCOMMERCE_LINES,
  nopCommerceArchive,
  nopCommerceMarketplaceArchive,
  readNopCommerceVersions,
  uploadedItems,
} from "../tools/release/nopcommerce-plugin.mjs";

import {
  DOTNET_PACKAGE_CSPROJS,
  dotnetPackageVersionFindings,
} from "../tools/release/nuget-release.mjs";

const prepare = fileURLToPath(new URL("../tools/release/npm-release.mjs", import.meta.url));

test("general release preparation preserves the independent BTCPay version", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "openreceive-release-version-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "release-fixture", version: "1.2.3", private: true }),
  );
  const plugin = path.join(
    root,
    "packages/dotnet/BTCPayServer.Plugins.OpenReceive/BTCPayServer.Plugins.OpenReceive.csproj",
  );
  mkdirSync(path.dirname(plugin), { recursive: true });
  const source = "<Project><PropertyGroup><Version>0.4.7</Version></PropertyGroup></Project>\n";
  writeFileSync(plugin, source);
  const quickstart = path.join(root, "docs/guides/quickstart-woocommerce.md");
  mkdirSync(path.dirname(quickstart), { recursive: true });
  writeFileSync(
    quickstart,
    "https://github.com/OpenReceive/openreceive/releases/download/v1.2.3/openreceive-wordpress-1.2.3.zip\ngit checkout v1.2.3\n",
  );
  // The nopCommerce plugin ships in the general release: its plugin.json and csproj move.
  const nopDir = path.join(root, "packages/dotnet/Nop.Plugin.Payments.OpenReceive");
  mkdirSync(nopDir, { recursive: true });
  const nopJson = path.join(nopDir, "plugin.json");
  writeFileSync(
    nopJson,
    '{\n  "SystemName": "Payments.OpenReceive",\n  "Version": "1.2.3",\n  "SupportedVersions": ["5.00"]\n}\n',
  );
  const nopCsproj = path.join(nopDir, "Nop.Plugin.Payments.OpenReceive.csproj");
  writeFileSync(
    nopCsproj,
    "<Project><PropertyGroup><Version>1.2.3</Version></PropertyGroup></Project>\n",
  );
  const run = (...extra) =>
    execFileSync(
      process.execPath,
      [prepare, "prepare", "--root", root, "--version", "patch", "--allow-dirty", ...extra],
      { encoding: "utf8", env: { ...process.env, npm_config_offline: "true" } },
    );
  const dryRun = run("--dry-run");
  assert.doesNotMatch(dryRun, /BTCPayServer/);
  assert.match(dryRun, /Nop\.Plugin\.Payments\.OpenReceive\/plugin\.json/);
  run();
  assert.equal(JSON.parse(readFileSync(path.join(root, "package.json"))).version, "1.2.4");
  assert.equal(readFileSync(plugin, "utf8"), source);
  assert.deepEqual(readNopCommerceVersions(root), { pluginJson: "1.2.4", csproj: "1.2.4" });
  // Only the plugin's own Version moves; the nopCommerce line it supports stays.
  assert.deepEqual(JSON.parse(readFileSync(nopJson, "utf8")).SupportedVersions, ["5.00"]);
  assert.match(
    readFileSync(quickstart, "utf8"),
    /download\/v1\.2\.4\/openreceive-wordpress-1\.2\.4\.zip/,
  );
  assert.match(readFileSync(quickstart, "utf8"), /git checkout v1\.2\.4/);
});

test("the nopCommerce marketplace ZIP points each line at its own plugin folder", () => {
  assert.equal(
    nopCommerceMarketplaceArchive("1.2.3"),
    "dist/openreceive-nopcommerce-marketplace-1.2.3.zip",
  );
  assert.deepEqual(
    uploadedItems().map(({ SupportedVersion, DirectoryPath, Type, SystemName }) => [
      SupportedVersion,
      DirectoryPath,
      Type,
      SystemName,
    ]),
    [
      ["5.00", "5.00/Payments.OpenReceive/", "Plugin", "Payments.OpenReceive"],
      ["4.90", "4.90/Payments.OpenReceive/", "Plugin", "Payments.OpenReceive"],
    ],
  );
});

test("the nopCommerce plugin ZIPs: the newest line's has no line in its name", () => {
  assert.deepEqual(NOPCOMMERCE_LINES, ["5.00", "4.90"]);
  assert.equal(nopCommerceArchive("1.2.3"), "dist/openreceive-nopcommerce-1.2.3.zip");
  assert.equal(nopCommerceArchive("1.2.3", "4.90"), "dist/openreceive-nopcommerce-4.90-1.2.3.zip");
});

test("release preparation moves both NuGet package versions and check:release compares them", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "openreceive-release-nuget-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "release-fixture", version: "1.2.3", private: true }),
  );
  const csproj = (version) =>
    `<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <Version>${version}</Version>\n    <PackageId>X</PackageId>\n  </PropertyGroup>\n</Project>\n`;
  for (const file of DOTNET_PACKAGE_CSPROJS) {
    mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
    writeFileSync(path.join(root, file), csproj("1.2.3"));
  }
  const plugin = path.join(
    root,
    "packages/dotnet/BTCPayServer.Plugins.OpenReceive/BTCPayServer.Plugins.OpenReceive.csproj",
  );
  mkdirSync(path.dirname(plugin), { recursive: true });
  writeFileSync(plugin, csproj("0.4.7"));
  assert.deepEqual(dotnetPackageVersionFindings(root, "1.2.3"), []);

  const run = (...extra) =>
    execFileSync(
      process.execPath,
      [prepare, "prepare", "--root", root, "--version", "minor", "--allow-dirty", ...extra],
      { encoding: "utf8", env: { ...process.env, npm_config_offline: "true" } },
    );
  const dryRun = run("--dry-run");
  for (const file of DOTNET_PACKAGE_CSPROJS) assert.ok(dryRun.includes(`- ${file}\n`), dryRun);
  const prepared = run();
  for (const file of DOTNET_PACKAGE_CSPROJS) {
    assert.equal(readFileSync(path.join(root, file), "utf8"), csproj("1.3.0"));
    assert.ok(prepared.includes(`- ${file}\n`), prepared);
  }
  assert.equal(readFileSync(plugin, "utf8"), csproj("0.4.7"));
  assert.deepEqual(dotnetPackageVersionFindings(root, "1.3.0"), []);

  // A csproj left behind, or missing, is a release-readiness finding.
  writeFileSync(path.join(root, DOTNET_PACKAGE_CSPROJS[1]), csproj("1.2.3"));
  rmSync(path.join(root, DOTNET_PACKAGE_CSPROJS[0]));
  assert.deepEqual(dotnetPackageVersionFindings(root, "1.3.0"), [
    `${DOTNET_PACKAGE_CSPROJS[0]}: missing`,
    `${DOTNET_PACKAGE_CSPROJS[1]}: <Version> 1.2.3 must be 1.3.0 (run npm run release:prepare)`,
  ]);
});

test("the repository's NuGet package versions match the workspace version", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const { version } = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  assert.deepEqual(dotnetPackageVersionFindings(root, version), []);
});
