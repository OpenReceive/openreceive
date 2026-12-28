#!/usr/bin/env node
// Releases the Go module. Go has no registry to upload to: a version is a tag
// of this repository, and a module in a subfolder carries the folder in it.
// This puts packages/go/v<version> on the commit of the general release
// v<version>, has Go's module proxy read it, and builds a program on it in an
// empty project, the way an application gets it.
//
//   node tools/release/go-module.mjs plan
//   node tools/release/go-module.mjs rehearse [<commit>]
//   node tools/release/go-module.mjs publish
//
// The proxy keeps a version forever, so publish refuses anything it is not sure
// of. It can run again at any time: a tag that is already there is only checked.
// rehearse makes no tag and tells the proxy nothing. It builds the same program
// on a pushed commit, read straight from GitHub.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { root } from "../shared/root.mjs";

export const GO_MODULE = "github.com/OpenReceive/openreceive/packages/go";
const FOLDER = "packages/go";
const REPOSITORY = "OpenReceive/openreceive";
const GATES = ["CI", "Release Dry Run"];

export const goTag = (version) => `${FOLDER}/v${version}`;

/** The module proxy writes an upper-case letter as "!" and the lower-case one. */
export const proxyUrl = (version) =>
  `https://proxy.golang.org/${GO_MODULE.replace(/[A-Z]/g, (letter) => `!${letter.toLowerCase()}`)}/@v/v${version}.info`;

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** The commit a tag of `remote` stands on, or undefined. */
export function taggedCommit(cwd, remote, tag) {
  const lines = git(cwd, ["ls-remote", remote, `refs/tags/${tag}`, `refs/tags/${tag}^{}`])
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split("\t"));
  // An annotated tag lists itself first, and then the commit with ^{}.
  return (lines.find(([, name]) => name.endsWith("^{}")) ?? lines[0])?.[0];
}

/** Refuses a commit whose module an application could not use. */
export function assertModule(cwd, commit, version) {
  assert.match(
    version,
    /^[01]\.\d+\.\d+$/,
    `Go ${version}: only 0.x and 1.x releases go out here.`,
  );
  const show = (file) => {
    try {
      return git(cwd, ["show", `${commit}:${FOLDER}/${file}`]);
    } catch {
      return assert.fail(`${commit.slice(0, 8)} has no ${FOLDER}/${file}.`);
    }
  };
  const manifest = show("go.mod");
  assert.equal(manifest.match(/^module (\S+)$/m)?.[1], GO_MODULE, "go.mod names another module.");
  assert.doesNotMatch(manifest, /^\s*replace\b/m, "go.mod replaces a module.");
  show("go.sum");
  show("LICENSE"); // pkg.go.dev shows no documentation for a module without one
}

/** Puts the Go tag on the release commit. Returns false when it is there already. */
export function pushGoTag({ cwd, remote, version }) {
  const release = taggedCommit(cwd, remote, `v${version}`);
  assert(release, `v${version} is not on ${remote}; push the general release first.`);
  const tag = goTag(version);
  const existing = taggedCommit(cwd, remote, tag);
  if (existing !== undefined) {
    assert.equal(
      existing,
      release,
      `${tag} is on another commit than v${version}. Do not move it: the module proxy keeps what it read. Release the next patch.`,
    );
    return false;
  }
  git(cwd, ["fetch", "--quiet", "--no-tags", remote, `refs/tags/v${version}`]);
  assertModule(cwd, release, version);
  // --force replaces only a local tag, left by a push that failed.
  git(cwd, ["tag", "--force", "-a", tag, "-m", `OpenReceive for Go v${version}`, release]);
  git(cwd, ["push", "--quiet", remote, `refs/tags/${tag}`]);
  return true;
}

function assertGreen(commit) {
  const fields = "workflowName,status,conclusion";
  const list = ["run", "list", "--repo", REPOSITORY, "--commit", commit, "--limit", "50"];
  const runs = JSON.parse(execFileSync("gh", [...list, "--json", fields], { encoding: "utf8" }));
  for (const gate of GATES) {
    assert(
      runs.some((entry) => entry.workflowName === gate && entry.conclusion === "success"),
      `${gate} has not passed on ${commit.slice(0, 8)}; nothing was tagged.`,
    );
  }
}

const PROGRAM = `package main

import (
	"fmt"

	openreceive "${GO_MODULE}"
	"${GO_MODULE}/openreceivehttp"
	"${GO_MODULE}/testkit"
)

func main() {
	statements, err := openreceive.Migration(openreceive.SQLite, "", "")
	if err != nil {
		panic(err)
	}
	_, _ = openreceivehttp.New, testkit.NewWallet
	fmt.Println("tables:", len(statements) > 0)
}
`;

/** Builds and runs a program on the module in an empty project, in Docker. */
function buildOutside(query, { direct }) {
  const work = path.join(root, "dist/go-module");
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  writeFileSync(path.join(work, "main.go"), PROGRAM);
  const script = [
    "set -e",
    "cp /program/main.go .",
    "go mod init example.com/check",
    `go get ${GO_MODULE}@${query}`,
    "go mod tidy",
    `go list -m -f '{{.Path}} {{.Version}}' ${GO_MODULE}`,
    "go run .",
  ].join("\n");
  // GOPRIVATE keeps a rehearsal away from the public proxy and checksums.
  const source = direct ? ["-e", `GOPRIVATE=${GO_MODULE}`] : [];
  const limits = ["--rm", "--init", "--memory", "4g", "--network", "host"];
  const mount = ["-v", `${work}:/program:ro`, "-w", "/check"];
  // The oldest Go the module promises.
  const command = ["golang:1.26-bookworm", "bash", "-c", script];
  const output = execFileSync("docker", ["run", ...limits, ...source, ...mount, ...command], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  assert.match(output, /^tables: true$/m, output);
  return output.split("\n").find((line) => line.startsWith(GO_MODULE));
}

async function waitFor(url, seconds, accept = async () => true) {
  for (const deadline = Date.now() + seconds * 1000; ; ) {
    const response = await fetch(url);
    if (response.ok && (await accept(response))) return true;
    if (Date.now() >= deadline) return false;
    console.error(`waiting for ${new URL(url).host}…`);
    await new Promise((resolve) => setTimeout(resolve, 10_000));
  }
}

async function main([command = "plan", argument]) {
  const version = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
  if (command === "plan") {
    const release = taggedCommit(root, "origin", `v${version}`);
    const existing = taggedCommit(root, "origin", goTag(version));
    console.log(`${GO_MODULE} v${version}: tag ${goTag(version)}`);
    console.log(release ? `v${version} is on ${release.slice(0, 8)}` : `v${version} is not pushed`);
    console.log(existing ? `already tagged on ${existing.slice(0, 8)}` : "not tagged yet");
    return;
  }
  if (command === "rehearse") {
    const commit = git(root, ["rev-parse", argument ?? "HEAD"]).trim();
    assertModule(root, commit, version);
    console.log(`${buildOutside(commit, { direct: true })} builds and runs in an empty project`);
    return;
  }
  assert.equal(command, "publish", `Unknown command ${command}. Use plan, rehearse or publish.`);
  const release = taggedCommit(root, "origin", `v${version}`);
  assert(release, `v${version} is not on origin; push the general release first.`);
  assertGreen(release);
  const pushed = pushGoTag({ cwd: root, remote: "origin", version });
  console.log(`${goTag(version)} ${pushed ? "pushed" : "is already there"}, on ${release}`);
  const served = await waitFor(proxyUrl(version), 600, async (response) => {
    const hash = (await response.json()).Origin?.Hash;
    assert(hash === undefined || hash === release, `The proxy holds v${version} from ${hash}.`);
    return true;
  });
  assert(served, "proxy.golang.org does not serve the version yet; run publish again later.");
  console.log(
    `${buildOutside(`v${version}`, { direct: false })} builds and runs in an empty project`,
  );
  const page = `https://pkg.go.dev/${GO_MODULE}@v${version}`;
  console.log(
    (await waitFor(page, 300))
      ? `listed: ${page}`
      : `not listed yet; open ${page} and press Request, or look again in an hour`,
  );
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await main(process.argv.slice(2));
}
