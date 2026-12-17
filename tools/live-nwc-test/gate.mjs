#!/usr/bin/env node

// The live half of the release gate: `npm run test:live:gate`.
//
// Every engine's smoke against the wallet in NWC_URI, with an invoice made
// and looked for through the production reconcile path, and then a brand-new
// WordPress shop that saves the same code the way a merchant does
// (wordpress-fresh-site.sh). Nothing here may skip: a missing NWC_URI or a
// missing toolchain fails the gate. When all of it passes, the gate writes
// .release/live-gate.json for this version and this source, and
// `npm run release:stamp` refuses to date a release without it.
//
// The deterministic suites run against test wallets we wrote ourselves. This
// is the run against a wallet we did not write.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LIVE_GATE_RECORD, sourceFingerprint, writeLiveGateRecord } from "../release/live-gate.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const version = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;

const steps = [
  ["Node engine", "npm", ["run", "-s", "test:live:nwc"]],
  ["Ruby engine", "npm", ["run", "-s", "test:live:ruby:nwc"]],
  ["Python engine", "npm", ["run", "-s", "test:live:python:nwc"]],
  ["PHP engine", "npm", ["run", "-s", "test:live:php:nwc"]],
  ["A new WordPress shop", "bash", ["tools/live-nwc-test/wordpress-fresh-site.sh"]],
];

const before = sourceFingerprint(root);
const env = {
  ...process.env,
  OPENRECEIVE_LIVE_REQUIRED: "1",
  OPENRECEIVE_LIVE_CREATE_INVOICE: "1",
};
const passed = [];
for (const [name, command, args] of steps) {
  console.log(`\n== Live wallet gate: ${name}`);
  const started = Date.now();
  const result = spawnSync(command, args, { cwd: root, env, stdio: "inherit" });
  if (result.status !== 0) {
    console.error(
      `\nLive wallet gate FAILED at "${name}" (exit ${result.status ?? result.signal}). ` +
        "No record was written; a release cannot be stamped from this source.",
    );
    process.exit(1);
  }
  passed.push({ name, seconds: Math.round((Date.now() - started) / 1000) });
}

if (sourceFingerprint(root) !== before) {
  console.error("\npackages/ changed while the live wallet gate ran. Run it again.");
  process.exit(1);
}

writeLiveGateRecord(root, {
  version,
  fingerprint: before,
  passed_at: new Date().toISOString(),
  checks: passed,
});
console.log(`\nLive wallet gate passed for ${version}. Recorded in ${LIVE_GATE_RECORD}.`);
