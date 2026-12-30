import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// tools/validate/check-workflows.mjs is the gate on the workflow files. These
// run it on a copy of this repository's own .github folder with one line
// changed, so a rule that stopped looking fails here.

const repo = fileURLToPath(new URL("../", import.meta.url));
const checker = path.join(repo, "tools/validate/check-workflows.mjs");

/** Runs the checker on a copy of .github after `change(read, write)` edited it. */
function check(t, change = () => {}) {
  const directory = mkdtempSync(path.join(tmpdir(), "check-workflows-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  cpSync(path.join(repo, ".github"), path.join(directory, ".github"), { recursive: true });
  for (const name of ["package.json", "package-lock.json"]) {
    cpSync(path.join(repo, name), path.join(directory, name));
  }
  const read = (file) => readFileSync(path.join(directory, file), "utf8");
  const write = (file, text) => writeFileSync(path.join(directory, file), text);
  change(read, write);
  const result = spawnSync(process.execPath, [checker], { cwd: directory, encoding: "utf8" });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

/** Replaces the one place `from` stands in `file`. */
function replaceOnce(read, write, file, from, to) {
  const text = read(file);
  assert.equal(text.split(from).length, 2, `${file} must hold ${JSON.stringify(from)} once`);
  write(file, text.replace(from, to));
}

test("the workflow files of this repository pass", (t) => {
  const result = check(t);
  assert.equal(result.status, 0, result.output);
});

test("every Composer split repository's deploy key must reach the publish step", (t) => {
  for (const name of ["OPENRECEIVE", "LARAVEL", "SYMFONY", "SYLIUS", "SHOPWARE"]) {
    const key = `COMPOSER_${name}_SSH_KEY`;
    const result = check(t, (read, write) =>
      replaceOnce(
        read,
        write,
        ".github/workflows/publish-composer.yml",
        `          ${key}: \${{ secrets.${key} }}\n`,
        "",
      ),
    );
    assert.equal(result.status, 1, `${key} left out must fail`);
    assert.match(result.output, new RegExp(`must wire the ${key} environment secret`));
  }
});

test("the Composer publish step receives no value but the keys and the bootstrap switch", (t) => {
  const result = check(t, (read, write) =>
    replaceOnce(
      read,
      write,
      ".github/workflows/publish-composer.yml",
      "          COMPOSER_BOOTSTRAP:",
      "          EXTRA_VALUE: one\n          COMPOSER_BOOTSTRAP:",
    ),
  );
  assert.equal(result.status, 1);
  assert.match(result.output, /deploy keys, COMPOSER_BOOTSTRAP and nothing else/);
});

test("an action used inside a local composite action must be pinned to a commit", (t) => {
  const action = ".github/actions/rails-ci/action.yml";
  const pinned = "ruby/setup-ruby@be3c7df29b3349ec6bcfc6b4792f1cf9f5237d18 # v1.343.0";
  const byTag = check(t, (read, write) =>
    replaceOnce(read, write, action, pinned, "ruby/setup-ruby@v1 # v1.343.0"),
  );
  assert.equal(byTag.status, 1);
  assert.match(byTag.output, /rails-ci\/action\.yml: .*pinned to a full commit SHA/);

  const noComment = check(t, (read, write) =>
    replaceOnce(read, write, action, pinned, pinned.replace(" # v1.343.0", "")),
  );
  assert.equal(noComment.status, 1);
  assert.match(noComment.output, /rails-ci\/action\.yml: .*"# vX" comment/);
});

test("a local composite action may not publish or hold a wallet code", (t) => {
  const action = ".github/actions/rails-ci/action.yml";
  for (const line of ["npm publish", "gem push built.gem", "echo secrets.NWC_URI"]) {
    const result = check(t, (read, write) =>
      replaceOnce(read, write, action, "    - run: bin/ci\n", `    - run: ${line}\n`),
    );
    assert.equal(result.status, 1, `${line} must fail`);
    assert.match(result.output, /rails-ci\/action\.yml: forbidden text/);
  }
});
