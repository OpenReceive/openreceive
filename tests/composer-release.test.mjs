import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const publisher = fileURLToPath(new URL("../tools/release/composer-release.mjs", import.meta.url));

test("Composer retries reproduce every version tag across runner identities and dates", (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "composer-retry-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const root = path.join(directory, "source");
  mkdirSync(root);
  const env = {
    PATH: process.env.PATH,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "First runner",
    GIT_AUTHOR_EMAIL: "first@example.test",
    GIT_COMMITTER_NAME: "First runner",
    GIT_COMMITTER_EMAIL: "first@example.test",
    GIT_AUTHOR_DATE: "2025-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2025-01-01T00:00:00Z",
  };
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, env, encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "--initial-branch=main");
  mkdirSync(path.join(root, "packages/php/openreceive/src"), { recursive: true });
  mkdirSync(path.join(root, "packages/php/laravel"), { recursive: true });
  mkdirSync(path.join(root, "packages/php/symfony"), { recursive: true });
  mkdirSync(path.join(root, "packages/php/sylius"), { recursive: true });
  mkdirSync(path.join(root, "packages/php/shopware"), { recursive: true });
  // The standalone checkout is a build output, ignored like in the real repo.
  const standalone = path.join(root, "packages/js/elements/dist/standalone");
  mkdirSync(standalone, { recursive: true });
  writeFileSync(path.join(standalone, "MANIFEST.json"), JSON.stringify({ version: "1.2.3" }));
  writeFileSync(path.join(standalone, "openreceive-checkout.js"), "/* checkout 1.2.3 */\n");
  writeFileSync(path.join(standalone, "openreceive-checkout.css"), "/* styles 1.2.3 */\n");
  writeFileSync(path.join(root, ".gitignore"), ".release/\npackages/js/elements/dist/\n");
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: "1.2.3" }));
  writeFileSync(
    path.join(root, "packages/php/openreceive/src/Version.php"),
    "<?php namespace OpenReceive; final class Version { public const VERSION = '1.2.3'; }\n",
  );
  writeFileSync(
    path.join(root, "packages/php/openreceive/composer.json"),
    JSON.stringify({ name: "openreceive/openreceive" }),
  );
  writeFileSync(
    path.join(root, "packages/php/laravel/composer.json"),
    JSON.stringify({
      name: "openreceive/laravel",
      require: { "openreceive/openreceive": "~1.2.3" },
      repositories: [{ type: "path", url: "../openreceive" }],
    }),
  );
  writeFileSync(
    path.join(root, "packages/php/symfony/composer.json"),
    JSON.stringify({
      name: "openreceive/symfony-bundle",
      require: { "openreceive/openreceive": "~1.2.3" },
      repositories: [{ type: "path", url: "../openreceive" }],
    }),
  );
  writeFileSync(
    path.join(root, "packages/php/sylius/composer.json"),
    JSON.stringify({
      name: "openreceive/sylius-plugin",
      require: { "openreceive/symfony-bundle": "~1.2.3" },
      repositories: [
        { type: "path", url: "../symfony" },
        { type: "path", url: "../openreceive" },
      ],
    }),
  );
  writeFileSync(
    path.join(root, "packages/php/shopware/composer.json"),
    JSON.stringify({
      name: "openreceive/shopware-plugin",
      version: "1.2.3",
      require: { "openreceive/openreceive": "~1.2.3" },
      repositories: [{ type: "path", url: "../openreceive" }],
    }),
  );
  git("add", ".");
  git("commit", "-m", "Fixture packages");
  const names = ["openreceive", "laravel", "symfony", "sylius", "shopware"];
  const remotes = names.map((name) => {
    const remote = path.join(directory, `${name}.git`);
    git("init", "--bare", remote);
    return remote;
  });
  const publish = () =>
    execFileSync(
      process.execPath,
      [
        publisher,
        "publish",
        "--root",
        root,
        "--skip-packagist",
        "--remote-openreceive",
        remotes[0],
        "--remote-laravel",
        remotes[1],
        "--remote-symfony",
        remotes[2],
        "--remote-sylius",
        remotes[3],
        "--remote-shopware",
        remotes[4],
      ],
      { cwd: root, env, encoding: "utf8", stdio: "pipe" },
    );
  const build = () =>
    execFileSync(process.execPath, [publisher, "build", "--root", root], {
      cwd: root,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  build();
  const originalRecord = readFileSync(
    path.join(root, ".release/composer/1.2.3/openreceive.json"),
    "utf8",
  );
  const originalMtime = statSync(path.join(root, ".release/composer/1.2.3/openreceive.json"), {
    bigint: true,
  }).mtimeNs;
  publish();
  assert.equal(
    statSync(path.join(root, ".release/composer/1.2.3/openreceive.json"), { bigint: true }).mtimeNs,
    originalMtime,
  );
  assert.equal(
    readFileSync(path.join(root, ".release/composer/1.2.3/openreceive.json"), "utf8"),
    originalRecord,
  );
  const firstTags = remotes.map((remote) => git("--git-dir", remote, "rev-parse", "v1.2.3"));
  env.GIT_AUTHOR_NAME = env.GIT_COMMITTER_NAME = "Second runner";
  env.GIT_AUTHOR_EMAIL = env.GIT_COMMITTER_EMAIL = "second@example.test";
  env.GIT_AUTHOR_DATE = env.GIT_COMMITTER_DATE = "2026-09-07T12:00:00Z";
  // Force a fresh split to retain the reproducibility regression across identities.
  rmSync(path.join(root, ".release/composer"), { recursive: true });
  publish();
  const secondTags = remotes.map((remote) => git("--git-dir", remote, "rev-parse", "v1.2.3"));
  assert.deepEqual(secondTags, firstTags);
  for (const [index, name] of names.entries()) {
    const record = JSON.parse(
      readFileSync(path.join(root, `.release/composer/1.2.3/${name}.json`), "utf8"),
    );
    assert.equal(record.commit, firstTags[index]);
    assert.equal(git("--git-dir", remotes[index], "rev-parse", "main"), firstTags[index]);
  }
  const laravel = JSON.parse(git("--git-dir", remotes[1], "show", "v1.2.3:composer.json"));
  assert.equal(laravel.repositories, undefined);
  assert.equal(laravel.require["openreceive/openreceive"], "~1.2.3");
  // The Sylius split drops both path repositories and carries the checkout build.
  const sylius = JSON.parse(git("--git-dir", remotes[3], "show", "v1.2.3:composer.json"));
  assert.equal(sylius.repositories, undefined);
  assert.equal(sylius.require["openreceive/symfony-bundle"], "~1.2.3");
  assert.equal(
    git("--git-dir", remotes[3], "show", "v1.2.3:public/openreceive-checkout.js"),
    "/* checkout 1.2.3 */",
  );
  assert.equal(
    git("--git-dir", remotes[3], "show", "v1.2.3:public/openreceive-checkout.css"),
    "/* styles 1.2.3 */",
  );
  // Packagist versions from tags: the Shopware split has no version field.
  const shopware = JSON.parse(git("--git-dir", remotes[4], "show", "v1.2.3:composer.json"));
  assert.equal(shopware.version, undefined);
  assert.equal(shopware.repositories, undefined);
  assert.equal(
    git(
      "--git-dir",
      remotes[4],
      "show",
      "v1.2.3:src/Resources/public/checkout/openreceive-checkout.js",
    ),
    "/* checkout 1.2.3 */",
  );
  // A stale source commit and an altered cached split are both rebuilt.
  const recordPath = path.join(root, ".release/composer/1.2.3/openreceive.json");
  const record = JSON.parse(readFileSync(recordPath, "utf8"));
  writeFileSync(recordPath, JSON.stringify({ ...record, commit: "0".repeat(40) }));
  build();
  assert.equal(JSON.parse(readFileSync(recordPath, "utf8")).commit, record.commit);
  writeFileSync(path.join(root, "packages/php/openreceive/src/new.php"), "<?php // new code\n");
  git("add", ".");
  git("commit", "-m", "New package source");
  build();
  const updated = JSON.parse(readFileSync(recordPath, "utf8"));
  assert.equal(updated.source_commit, git("rev-parse", "HEAD"));
  assert.notEqual(updated.commit, record.commit);
});

test("Composer build refuses a standalone checkout from another version", (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "composer-assets-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const env = {
    PATH: process.env.PATH,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Runner",
    GIT_AUTHOR_EMAIL: "runner@example.test",
    GIT_COMMITTER_NAME: "Runner",
    GIT_COMMITTER_EMAIL: "runner@example.test",
  };
  const git = (...args) =>
    execFileSync("git", args, { cwd: directory, env, encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "--initial-branch=main");
  mkdirSync(path.join(directory, "packages/php/openreceive/src"), { recursive: true });
  mkdirSync(path.join(directory, "packages/php/sylius"), { recursive: true });
  const standalone = path.join(directory, "packages/js/elements/dist/standalone");
  mkdirSync(standalone, { recursive: true });
  writeFileSync(path.join(standalone, "MANIFEST.json"), JSON.stringify({ version: "1.2.2" }));
  writeFileSync(path.join(directory, ".gitignore"), ".release/\npackages/js/elements/dist/\n");
  writeFileSync(path.join(directory, "package.json"), JSON.stringify({ version: "1.2.3" }));
  writeFileSync(
    path.join(directory, "packages/php/openreceive/src/Version.php"),
    "<?php namespace OpenReceive; final class Version { public const VERSION = '1.2.3'; }\n",
  );
  writeFileSync(
    path.join(directory, "packages/php/sylius/composer.json"),
    JSON.stringify({ name: "openreceive/sylius-plugin" }),
  );
  git("add", ".");
  git("commit", "-m", "Fixture");
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [publisher, "build", "--root", directory, "--only", "sylius"],
        { cwd: directory, env, encoding: "utf8", stdio: "pipe" },
      ),
    (error) => /is version 1\.2\.2, not 1\.2\.3/.test(String(error.stderr)),
  );
});

// phrity/websocket 3.8.3 (2026-12-26) requires symfony/polyfill-php82, whose
// stubs declare the namespace Random for older PHP. Strauss prefixes every
// namespace a bundled package declares, so it also rewrote PHP's own
// Random\Randomizer in our wallet connection, and no new shop could save its
// code. A plugin that requires PHP 8.2 never needs that polyfill: `replace`
// keeps it out.
test("no prefixed plugin bundles a polyfill that declares PHP's own namespaces", () => {
  const packages = new URL("../packages/php/", import.meta.url);
  const prefixed = readdirSync(packages).filter((name) => {
    const manifest = new URL(`${name}/composer.json`, packages);
    return existsSync(manifest) && JSON.parse(readFileSync(manifest, "utf8")).extra?.strauss;
  });
  assert.ok(prefixed.length >= 9, `only ${prefixed.length} prefixed plugins`);
  for (const name of prefixed) {
    const lock = JSON.parse(readFileSync(new URL(`${name}/composer.lock`, packages), "utf8"));
    const polyfills = lock.packages
      .map((entry) => entry.name)
      .filter((entry) => /^symfony\/polyfill-php(8[2-9]|9\d)$/.test(entry));
    assert.deepEqual(polyfills, [], `packages/php/${name}: add it to "replace" in composer.json`);
  }
});
