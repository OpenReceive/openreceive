import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  MAGENTO_SPLITS,
  publishTree,
  splitComposerJson,
} from "../tools/release/magento-packagist.mjs";

test("the Magento splits publish the engine before the module that requires it", () => {
  assert.deepEqual(
    MAGENTO_SPLITS.map(({ name }) => name),
    ["openreceive/magento2-engine", "openreceive/magento2-module"],
  );
  assert.equal(MAGENTO_SPLITS[1].zip("1.2.3"), "openreceive-magento2-module-1.2.3.zip");
});

test("the split composer.json drops the Marketplace version field and refuses another version", () => {
  const source = JSON.stringify({ name: "openreceive/magento2-engine", version: "1.2.3" });
  assert.deepEqual(JSON.parse(splitComposerJson(source, "openreceive/magento2-engine", "1.2.3")), {
    name: "openreceive/magento2-engine",
  });
  assert.throws(
    () => splitComposerJson(source, "openreceive/magento2-engine", "1.2.4"),
    /holds openreceive\/magento2-engine 1\.2\.3/,
  );
  assert.throws(
    () => splitComposerJson(source, "openreceive/magento2-module", "1.2.3"),
    /names openreceive\/magento2-engine/,
  );
});

test("publishTree commits the package to main, tags it, and leaves a published tag alone", (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "magento-packagist-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const remote = path.join(directory, "split.git");
  execFileSync("git", ["init", "--bare", "--initial-branch=main", remote], { env });
  const unpacked = path.join(directory, "unpacked");
  mkdirSync(path.join(unpacked, "vendor"), { recursive: true });
  writeFileSync(
    path.join(unpacked, "composer.json"),
    JSON.stringify({ name: "openreceive/magento2-engine", version: "1.2.3" }),
  );
  writeFileSync(path.join(unpacked, "vendor/autoload.php"), "<?php\n");
  const work = path.join(directory, "work");
  mkdirSync(work);
  const options = {
    unpacked,
    remote,
    version: "1.2.3",
    name: "openreceive/magento2-engine",
    work,
    identity: { name: "OpenReceive", email: "info@openreceive.org" },
  };
  const saved = { ...process.env };
  Object.assign(process.env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" });
  t.after(() => {
    for (const key of ["GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
  assert.equal(publishTree(options), true);
  const show = (spec) =>
    execFileSync("git", ["--git-dir", remote, "show", spec], { env, encoding: "utf8" });
  assert.deepEqual(JSON.parse(show("v1.2.3:composer.json")), {
    name: "openreceive/magento2-engine",
  });
  assert.equal(show("main:vendor/autoload.php"), "<?php\n");
  assert.equal(publishTree(options), false);
});
