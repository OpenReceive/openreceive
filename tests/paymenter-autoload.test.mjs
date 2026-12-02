import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const hasPhp = spawnSync("php", ["-v"]).status === 0;

// Paymenter's Admin → Extensions → Upload Extension require_once's
// OpenReceive.php from a temporary unzip folder, deletes that folder after
// copying the extension to extensions/Gateways/OpenReceive, and installs it
// in the same request. 0.6.6 opened vendor.phar at include time, so the
// install read a phar that no longer existed and left no tables.
test("the Paymenter extension's vendor.phar loads from its final folder after an upload", {
  skip: !hasPhp && "php is not installed",
}, () => {
  const work = mkdtempSync(path.join(tmpdir(), "openreceive-paymenter-autoload-"));
  try {
    const temporary = path.join(work, "storage/app/extensions/upload/OpenReceive");
    const final = path.join(work, "app/extensions/Gateways/OpenReceive");
    mkdirSync(temporary, { recursive: true });
    cpSync(
      path.join(root, "packages/php/paymenter/autoload.php"),
      path.join(temporary, "autoload.php"),
    );

    // A stand-in for the release's vendor.phar: an autoloader for one prefixed class.
    const pharSource = path.join(work, "phar-src");
    mkdirSync(pharSource);
    writeFileSync(
      path.join(pharSource, "autoload.php"),
      `<?php
spl_autoload_register(static function (string $class): void {
    if ($class === 'OpenReceive\\\\Paymenter\\\\Vendor\\\\Probe') {
        require __DIR__ . '/Probe.php';
    }
});
`,
    );
    writeFileSync(
      path.join(pharSource, "Probe.php"),
      "<?php namespace OpenReceive\\Paymenter\\Vendor; final class Probe { public const OK = 'loaded'; }\n",
    );
    execFileSync("php", [
      "-d",
      "phar.readonly=0",
      "-r",
      "$p = new Phar($argv[1]); $p->buildFromDirectory($argv[2]);",
      path.join(temporary, "vendor.phar"),
      pharSource,
    ]);

    const script = path.join(work, "upload.php");
    writeFileSync(
      script,
      `<?php
function base_path(string $path = ''): string { return ${JSON.stringify(path.join(work, "app"))} . '/' . $path; }
require_once $argv[1] . '/autoload.php';
// Paymenter copies the folder to its final place and deletes the temporary one.
mkdir(dirname($argv[2]), 0777, true);
rename($argv[1], $argv[2]);
echo \\OpenReceive\\Paymenter\\Vendor\\Probe::OK;
`,
    );
    const run = spawnSync("php", [script, temporary, final], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr + run.stdout);
    assert.equal(run.stdout, "loaded");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
