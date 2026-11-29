// The NuGet packages (OpenReceive and OpenReceive.AspNetCore) release in
// lockstep with the npm workspace: each csproj's <Version> is the package
// version. release:prepare rewrites both, and check:release compares them with
// the release version. The BTCPay Server plugin (dotnet-plugin.mjs) and the
// nopCommerce plugin version independently and are never touched here.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export const DOTNET_PACKAGE_CSPROJS = [
  path.join("packages", "dotnet", "OpenReceive", "OpenReceive.csproj"),
  path.join("packages", "dotnet", "OpenReceive.AspNetCore", "OpenReceive.AspNetCore.csproj"),
];

const VERSION_ELEMENT = /<Version>([^<]*)<\/Version>/;

/** Each package csproj with the <Version> it carries (undefined when it has none). */
export function readDotnetPackageVersions(root) {
  return DOTNET_PACKAGE_CSPROJS.filter((file) => existsSync(path.join(root, file))).map((file) => ({
    file,
    version: readFileSync(path.join(root, file), "utf8").match(VERSION_ELEMENT)?.[1],
  }));
}

/** Moves every package csproj's <Version> to targetVersion; returns the files it changed. */
export function updateDotnetPackageVersions(root, targetVersion) {
  const changed = [];
  for (const file of DOTNET_PACKAGE_CSPROJS) {
    const csproj = path.join(root, file);
    if (!existsSync(csproj)) continue;
    const source = readFileSync(csproj, "utf8");
    if (!VERSION_ELEMENT.test(source)) {
      throw new Error(`${file}: no <Version> element to move to ${targetVersion}`);
    }
    const updated = source.replace(VERSION_ELEMENT, `<Version>${targetVersion}</Version>`);
    if (updated !== source) {
      writeFileSync(csproj, updated);
      changed.push(file);
    }
  }
  return changed;
}

/** Release-readiness findings: a missing package csproj, or a <Version> other than the release. */
export function dotnetPackageVersionFindings(root, releaseVersion) {
  const findings = [];
  const found = readDotnetPackageVersions(root);
  for (const file of DOTNET_PACKAGE_CSPROJS) {
    const entry = found.find((candidate) => candidate.file === file);
    if (entry === undefined) {
      findings.push(`${file}: missing`);
    } else if (entry.version === undefined) {
      findings.push(`${file}: missing <Version>`);
    } else if (entry.version !== releaseVersion) {
      findings.push(
        `${file}: <Version> ${entry.version} must be ${releaseVersion} (run npm run release:prepare)`,
      );
    }
  }
  return findings;
}
