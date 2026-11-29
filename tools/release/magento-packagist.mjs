#!/usr/bin/env node
// Publishes the two Magento packages to Packagist after a release. They are
// build outputs (tools/release/magento-module.mjs), not directories of the
// monorepo, so `git subtree split` cannot make them: this takes the module and
// engine ZIPs from the published GitHub release, the same bytes Adobe Commerce
// Marketplace receives, and commits each one's files to its read-only split
// repository, which Packagist watches:
//
//   OpenReceive/openreceive-magento2-engine  openreceive/magento2-engine
//   OpenReceive/openreceive-magento2         openreceive/magento2-module
//
// Each split gets one new commit on main and the tag v<version>. The ZIPs'
// composer.json carries a `version` field for the Marketplace; the split drops
// it, because Packagist versions from tags. The engine goes first: the module
// requires that exact engine version.
//
//   node tools/release/magento-packagist.mjs plan
//   node tools/release/magento-packagist.mjs publish [--zip-dir <dir>] [--skip-packagist]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { root } from "../shared/root.mjs";
import { composerNormalizedVersion, packagistMetadataUrl } from "./composer-release.mjs";

export const MAGENTO_SPLITS = [
  {
    name: "openreceive/magento2-engine",
    zip: (version) => `openreceive-magento2-engine-${version}.zip`,
    repository: "OpenReceive/openreceive-magento2-engine",
  },
  {
    name: "openreceive/magento2-module",
    zip: (version) => `openreceive-magento2-module-${version}.zip`,
    repository: "OpenReceive/openreceive-magento2",
  },
];

/** The ZIP's composer.json as the split carries it: the same, without `version`. */
export function splitComposerJson(source, name, version) {
  const manifest = JSON.parse(source);
  assert.equal(manifest.name, name, `The ZIP's composer.json names ${manifest.name}.`);
  assert.equal(manifest.version, version, `The ZIP holds ${name} ${manifest.version}.`);
  delete manifest.version;
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

function git(cwd, args, options = {}) {
  return execFileSync("git", args, { cwd, encoding: "utf8", ...options });
}

/** A split repository through the same remote host as this checkout's origin. */
function remoteFor(repository) {
  const origin = git(root, ["remote", "get-url", "origin"]).trim();
  assert.match(origin, /OpenReceive\/openreceive(\.git)?$/, `Unexpected origin ${origin}.`);
  return origin.replace(/OpenReceive\/openreceive(\.git)?$/, `${repository}.git`);
}

async function releaseZip(version, name, zipDir, work) {
  if (zipDir) {
    const file = path.resolve(zipDir, name);
    assert(existsSync(file), `${file} is missing.`);
    return file;
  }
  const url = `https://github.com/OpenReceive/openreceive/releases/download/v${version}/${name}`;
  const response = await fetch(url);
  assert(response.ok, `${url} answered ${response.status}; publish the GitHub release first.`);
  const file = path.join(work, name);
  writeFileSync(file, Buffer.from(await response.arrayBuffer()));
  return file;
}

async function waitForPackagist(name, version, timeoutSeconds = 1200) {
  const deadline = Date.now() + timeoutSeconds * 1000;
  const normalized = composerNormalizedVersion(version);
  for (;;) {
    const response = await fetch(packagistMetadataUrl(name), {
      headers: { accept: "application/json", "user-agent": "openreceive-release" },
    });
    if (response.ok) {
      const versions = (await response.json())?.packages?.[name] ?? [];
      if (versions.some((entry) => entry?.version_normalized === normalized)) return true;
    }
    if (Date.now() >= deadline) return false;
    console.error(`waiting for packagist.org to list ${name} ${version}…`);
    await new Promise((resolve) => setTimeout(resolve, 15_000));
  }
}

/** Commits the unpacked package to main of `remote` and tags it v<version>. */
export function publishTree({ unpacked, remote, version, name, work, identity }) {
  const clone = path.join(work, `${name.replace("/", "-")}-repository`);
  rmSync(clone, { recursive: true, force: true });
  git(work, ["clone", "--quiet", "--no-checkout", remote, clone], { stdio: "pipe" });
  const author = Object.entries(identity).flatMap(([key, value]) => ["-c", `user.${key}=${value}`]);
  const tag = `v${version}`;
  if (git(clone, ["ls-remote", "--tags", "origin", tag]).trim() !== "") {
    console.log(`${name}: ${tag} is already published`);
    return false;
  }
  const exists = git(clone, ["ls-remote", "--heads", "origin", "main"]).trim() !== "";
  if (exists) git(clone, ["checkout", "--quiet", "-B", "main", "origin/main"]);
  else git(clone, ["checkout", "--quiet", "--orphan", "main"]);
  git(clone, ["rm", "-rqf", "--ignore-unmatch", "."]);
  cpSync(unpacked, clone, { recursive: true });
  writeFileSync(
    path.join(clone, "composer.json"),
    splitComposerJson(readFileSync(path.join(unpacked, "composer.json"), "utf8"), name, version),
  );
  git(clone, ["add", "-A"]);
  git(clone, [...author, "commit", "--quiet", "--allow-empty", "-m", `${name} ${version}`]);
  git(clone, [...author, "tag", "-a", tag, "-m", `${name} ${version}`]);
  git(clone, ["push", "--quiet", "origin", "main:main", `refs/tags/${tag}`], { stdio: "inherit" });
  console.log(`${name}: pushed main and ${tag} to ${remote}`);
  return true;
}

export async function main(argv) {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      "zip-dir": { type: "string" },
      "skip-packagist": { type: "boolean" },
      "remote-engine": { type: "string" },
      "remote-module": { type: "string" },
    },
  });
  const command = positionals[0] ?? "plan";
  const version = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
  if (command === "plan") {
    for (const split of MAGENTO_SPLITS) {
      console.log(
        `${split.name} ${version}: ${split.zip(version)} → ${split.repository} v${version}`,
      );
    }
    return;
  }
  assert.equal(command, "publish", `Unknown command ${command}. Use plan or publish.`);
  const work = path.join(root, "dist/magento-packagist");
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  const identity = Object.fromEntries(
    ["name", "email"].map((key) => [key, git(root, ["config", `user.${key}`]).trim()]),
  );
  const remotes = {
    "openreceive/magento2-engine": values["remote-engine"],
    "openreceive/magento2-module": values["remote-module"],
  };
  for (const split of MAGENTO_SPLITS) {
    const zip = await releaseZip(version, split.zip(version), values["zip-dir"], work);
    const unpacked = path.join(work, split.name.replace("/", "-"));
    execFileSync("unzip", ["-q", zip, "-d", unpacked]);
    assert(
      existsSync(path.join(unpacked, "composer.json")),
      `${zip} has no composer.json at its root.`,
    );
    publishTree({
      unpacked,
      remote: remotes[split.name] ?? remoteFor(split.repository),
      version,
      name: split.name,
      work,
      identity,
    });
    if (values["skip-packagist"]) continue;
    assert(
      await waitForPackagist(split.name, version),
      `${split.name} ${version} did not appear on packagist.org in time; check the package page.`,
    );
    console.log(`packagist.org lists ${split.name} ${version}`);
  }
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await main(process.argv.slice(2));
}
