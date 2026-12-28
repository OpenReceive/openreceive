import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  GO_MODULE,
  goTag,
  proxyUrl,
  pushGoTag,
  taggedCommit,
} from "../tools/release/go-module.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function repository(t, files) {
  const directory = mkdtempSync(path.join(tmpdir(), "go-module-release-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const remote = path.join(directory, "origin.git");
  const cwd = path.join(directory, "checkout");
  const git = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  mkdirSync(path.join(cwd, "packages/go"), { recursive: true });
  execFileSync("git", ["init", "--quiet", "--bare", remote]);
  git("init", "--quiet");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("remote", "add", "origin", remote);
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(path.join(cwd, "packages/go", name), content);
  }
  const commit = (message) => {
    git("add", "-A");
    git("commit", "--quiet", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  };
  const publish = () => pushGoTag({ cwd, remote: "origin", version: "1.2.3" });
  return { cwd, git, commit, publish };
}

const usable = { "go.mod": `module ${GO_MODULE}\n\ngo 1.26.0\n`, "go.sum": "", LICENSE: "MIT\n" };

test("the Go tag names the folder and lands on the general release's commit", (t) => {
  const { cwd, git, commit, publish } = repository(t, usable);
  const release = commit("release");
  assert.throws(publish, /v1\.2\.3 is not on origin/);
  git("tag", "-a", "v1.2.3", "-m", "release");
  git("push", "--quiet", "origin", "v1.2.3");
  commit("later work");
  assert.equal(publish(), true);
  assert.equal(goTag("1.2.3"), "packages/go/v1.2.3");
  assert.equal(taggedCommit(cwd, "origin", goTag("1.2.3")), release);
  assert.equal(publish(), false);
});

test("a Go tag on another commit is never moved", (t) => {
  const { git, commit, publish } = repository(t, usable);
  commit("first");
  git("tag", "packages/go/v1.2.3");
  commit("second");
  git("tag", "v1.2.3");
  git("push", "--quiet", "origin", "v1.2.3", "packages/go/v1.2.3");
  assert.throws(publish, /Do not move it/);
});

for (const [name, files, expected] of [
  ["a release without the module", { other: "" }, /has no packages\/go\/go\.mod/],
  [
    "another module path",
    { ...usable, "go.mod": "module example.com/other\n" },
    /names another module/,
  ],
  [
    "a replaced module",
    { ...usable, "go.mod": `${usable["go.mod"]}\nreplace example.com/a => ../a\n` },
    /replaces a module/,
  ],
  [
    "a module without a license",
    { "go.mod": usable["go.mod"], "go.sum": "" },
    /has no packages\/go\/LICENSE/,
  ],
]) {
  test(`${name} gets no Go tag`, (t) => {
    const { cwd, git, commit, publish } = repository(t, files);
    commit("release");
    git("tag", "v1.2.3");
    git("push", "--quiet", "origin", "v1.2.3");
    assert.throws(publish, expected);
    assert.equal(taggedCommit(cwd, "origin", goTag("1.2.3")), undefined);
  });
}

test("the proxy address escapes upper-case letters", () => {
  assert.equal(
    proxyUrl("1.2.3"),
    "https://proxy.golang.org/github.com/!open!receive/openreceive/packages/go/@v/v1.2.3.info",
  );
});

// A pattern in a workflow matches "/" only with "**". The Go tag must start no
// publishing run: the general release's own tag already did.
test("no workflow starts on the Go tag", () => {
  const folder = path.join(root, ".github/workflows");
  let filters = 0;
  for (const name of readdirSync(folder)) {
    const source = readFileSync(path.join(folder, name), "utf8");
    const tags = source.match(/^ {4}tags:.*(?:\n {6}.*)*/m)?.[0];
    if (tags === undefined) continue;
    filters += 1;
    assert.doesNotMatch(tags, /\*\*|packages/, name);
    assert.match(tags, /"(?:btcpay-)?v\*"/, name);
  }
  assert.ok(filters >= 7, `${filters} workflows start on a tag`);
});
