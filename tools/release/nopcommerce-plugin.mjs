#!/usr/bin/env node
// Builds the nopCommerce plugin ZIPs, one per nopCommerce line, each holding one top-level
// Payments.OpenReceive/ folder with plugin.json in it: the layout nopCommerce's
// Configuration → Local plugins → "Upload plugin or theme" takes (UploadService unzips an
// archive with a single root folder and plugin.json directly inside it into Plugins/), and
// the one the nopCommerce marketplace takes.
//
// - dist/openreceive-nopcommerce-<version>.zip, nopCommerce 5.00 (.NET 10)
// - dist/openreceive-nopcommerce-4.90-<version>.zip, nopCommerce 4.90 (.NET 9)
// - dist/openreceive-nopcommerce-marketplace-<version>.zip, both lines in one archive for the
//   nopCommerce marketplace, which takes one package per extension: uploadedItems.json at its
//   root points each line at its own <line>/Payments.OpenReceive/ folder, and the admin's
//   upload installs the one whose SupportedVersion matches the store (UploadService).
//
// Each plugin.json names the one line it runs on (SupportedVersions), and nopCommerce refuses
// the other one at upload. The folder holds the plugin and engine assemblies, Views/, logo.png
// and the standalone checkout in Content/. The build runs in the .NET SDK container
// (packages/dotnet/docker/build-nopcommerce-plugin.sh), so it needs Docker, not a host SDK.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { root } from "../shared/root.mjs";
import { copyCheckoutAssets } from "./php-extension-bundle.mjs";

export const NOPCOMMERCE_PLUGIN_DIR = "packages/dotnet/Nop.Plugin.Payments.OpenReceive";
export const NOPCOMMERCE_PLUGIN_JSON = `${NOPCOMMERCE_PLUGIN_DIR}/plugin.json`;
export const NOPCOMMERCE_PLUGIN_CSPROJ = `${NOPCOMMERCE_PLUGIN_DIR}/Nop.Plugin.Payments.OpenReceive.csproj`;
// The nopCommerce lines a release builds for, newest first; the first one's ZIP has no line in its name.
export const NOPCOMMERCE_LINES = ["5.00", "4.90"];
const FOLDER = "Payments.OpenReceive";

/** The release ZIP for one nopCommerce line, relative to the repository root. */
export function nopCommerceArchive(version, line = NOPCOMMERCE_LINES[0]) {
  return line === NOPCOMMERCE_LINES[0]
    ? `dist/openreceive-nopcommerce-${version}.zip`
    : `dist/openreceive-nopcommerce-${line}-${version}.zip`;
}

/** The one-package archive the nopCommerce marketplace takes, relative to the repository root. */
export function nopCommerceMarketplaceArchive(version) {
  return `dist/openreceive-nopcommerce-marketplace-${version}.zip`;
}

/** uploadedItems.json for the marketplace archive: one plugin entry per nopCommerce line. */
export function uploadedItems(lines = NOPCOMMERCE_LINES) {
  return lines.map((line) => ({
    Type: "Plugin",
    SystemName: FOLDER,
    SupportedVersion: line,
    DirectoryPath: `${line}/${FOLDER}/`,
    SourceDirectoryPath: FOLDER,
  }));
}

/** Combines the per-line ZIPs (built first) into the marketplace archive. */
function buildMarketplace(version) {
  const staging = path.join(root, "dist/nopcommerce-marketplace-build");
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  for (const line of NOPCOMMERCE_LINES) {
    const archive = path.join(root, nopCommerceArchive(version, line));
    assert(existsSync(archive), `${archive} is missing: build every line first.`);
    mkdirSync(path.join(staging, line));
    execFileSync("unzip", ["-q", archive, "-d", path.join(staging, line)]);
  }
  writeFileSync(
    path.join(staging, "uploadedItems.json"),
    `${JSON.stringify(uploadedItems(), null, 2)}\n`,
  );
  const archive = path.join(root, nopCommerceMarketplaceArchive(version));
  rmSync(archive, { force: true });
  execFileSync("zip", ["-qrX", archive, "uploadedItems.json", ...NOPCOMMERCE_LINES], {
    cwd: staging,
    stdio: "inherit",
  });
  const entries = zipEntries(archive);
  for (const line of NOPCOMMERCE_LINES) {
    assert(
      entries.includes(`${line}/${FOLDER}/plugin.json`),
      `The marketplace ZIP must hold ${line}/${FOLDER}/plugin.json.`,
    );
  }
  console.log(`Built ${archive}`);
}

/** The plugin's own version, from plugin.json and the csproj; undefined where a file is missing. */
export function readNopCommerceVersions(directory) {
  const read = (file, pattern) => {
    const full = path.join(directory, file);
    return existsSync(full) ? readFileSync(full, "utf8").match(pattern)?.[1] : undefined;
  };
  return {
    pluginJson: read(NOPCOMMERCE_PLUGIN_JSON, /"Version":\s*"([^"]+)"/),
    csproj: read(NOPCOMMERCE_PLUGIN_CSPROJ, /<Version>([^<]+)<\/Version>/),
  };
}

/** Moves plugin.json's Version and the csproj's <Version> to the release (release:prepare). */
export function updateNopCommerceVersions(directory, targetVersion) {
  const changed = [];
  for (const [file, pattern, replacement] of [
    [NOPCOMMERCE_PLUGIN_JSON, /"Version":\s*"[^"]+"/, `"Version": "${targetVersion}"`],
    [NOPCOMMERCE_PLUGIN_CSPROJ, /<Version>[^<]+<\/Version>/, `<Version>${targetVersion}</Version>`],
  ]) {
    const full = path.join(directory, file);
    if (!existsSync(full)) continue;
    const source = readFileSync(full, "utf8");
    const updated = source.replace(pattern, replacement);
    if (updated !== source) {
      writeFileSync(full, updated);
      changed.push(file);
    }
  }
  return changed;
}

function zipEntries(archive) {
  return execFileSync("unzip", ["-Z1", archive], { encoding: "utf8" })
    .split("\n")
    .filter((entry) => entry !== "" && !entry.endsWith("/"));
}

function build(version, line) {
  const dotnet = path.join(root, "packages/dotnet");
  const stateFolder = line === NOPCOMMERCE_LINES[0] ? "nopcommerce" : `nopcommerce-${line}`;
  execFileSync("bash", [path.join(dotnet, "docker/build-nopcommerce-plugin.sh")], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, NOPCOMMERCE_VERSION: line },
  });
  const built = path.join(dotnet, "docker/.state", stateFolder, FOLDER);
  const staging = path.join(root, "dist/nopcommerce-build", line);
  const plugin = path.join(staging, FOLDER);
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  cpSync(built, plugin, { recursive: true });
  cpSync(path.join(root, "LICENSE"), path.join(plugin, "LICENSE"));
  cpSync(path.join(root, NOPCOMMERCE_PLUGIN_DIR, "README.md"), path.join(plugin, "README.md"));

  const descriptor = JSON.parse(readFileSync(path.join(plugin, "plugin.json"), "utf8"));
  assert.equal(descriptor.Version, version, "plugin.json's Version must match the release.");
  assert.deepEqual(
    descriptor.SupportedVersions,
    [line],
    `plugin.json must declare nopCommerce ${line} only.`,
  );
  assert.equal(descriptor.SystemName, FOLDER, "nopCommerce finds the plugin by its folder.");
  const assets = JSON.parse(readFileSync(path.join(plugin, "Content/MANIFEST.json"), "utf8"));
  assert.equal(assets.version, version, "The bundled standalone checkout must match the release.");

  const archive = path.join(root, nopCommerceArchive(version, line));
  rmSync(archive, { force: true });
  execFileSync("zip", ["-qr", archive, FOLDER], { cwd: staging, stdio: "inherit" });
  const entries = zipEntries(archive);
  assert.deepEqual(
    entries.filter((entry) => !entry.startsWith(`${FOLDER}/`)),
    [],
    `The ZIP holds one folder, ${FOLDER}/ (nopCommerce's upload takes a single root folder).`,
  );
  for (const required of [
    "plugin.json",
    "logo.png",
    "Nop.Plugin.Payments.OpenReceive.dll",
    "OpenReceive.dll",
    "OpenReceive.AspNetCore.dll",
    "NNostr.Client.dll",
    "Views/Configure.cshtml",
    "Views/Pay.cshtml",
    "Views/_ViewImports.cshtml",
    "Content/openreceive-checkout.js",
    "Content/openreceive-checkout.css",
    "Content/MANIFEST.json",
    "LICENSE",
  ]) {
    assert(entries.includes(`${FOLDER}/${required}`), `The ZIP must hold ${FOLDER}/${required}.`);
  }
  // nopCommerce loads its own assemblies; a copy in the plugin folder would shadow them.
  assert.deepEqual(
    entries.filter((entry) =>
      /^Payments\.OpenReceive\/(Nop\.(?!Plugin\.Payments\.OpenReceive\.)[^/]+\.dll|.+\.pdb|refs\/)/.test(
        entry,
      ),
    ),
    [],
    "The ZIP holds no nopCommerce assemblies, symbols or reference assemblies.",
  );
  console.log(`Built ${archive}`);
}

export function main(args) {
  const version = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
  const [command = "plan", ...lines] = args;
  const selected = lines.length > 0 ? lines : NOPCOMMERCE_LINES;
  for (const line of selected) {
    assert(NOPCOMMERCE_LINES.includes(line), `Unknown nopCommerce line ${line}.`);
  }
  if (command === "plan") {
    for (const line of selected) {
      console.log(
        `Build nopCommerce ${line} plugin ${version}: ${nopCommerceArchive(version, line)}`,
      );
    }
    console.log("Needs Docker (the .NET SDK container) and npm run build:packages.");
  } else if (command === "build") {
    const declared = readNopCommerceVersions(root);
    assert.equal(declared.pluginJson, version, `${NOPCOMMERCE_PLUGIN_JSON} Version must match.`);
    assert.equal(declared.csproj, version, `${NOPCOMMERCE_PLUGIN_CSPROJ} <Version> must match.`);
    // The plugin build copies Content/ next to its assembly; refresh it from this checkout.
    const content = path.join(root, NOPCOMMERCE_PLUGIN_DIR, "Content");
    mkdirSync(content, { recursive: true });
    copyCheckoutAssets(content, version);
    for (const line of selected) build(version, line);
    if (selected.length === NOPCOMMERCE_LINES.length) buildMarketplace(version);
  } else {
    console.error(`Unknown command ${command}. Use plan or build [5.00|4.90].`);
    process.exit(2);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  main(process.argv.slice(2));
