#!/usr/bin/env node

// The live half of the release gate: `npm run test:live:gate`.
//
// Every engine's smoke against the wallet in NWC_URI, with an invoice made
// and looked for through the production reconcile path; every engine's
// read-only call to the swap provider in LSC_URI_PRIMARY (swap-service.*: the
// coin list and one price, never an order); and then a brand-new WordPress
// shop that saves a wallet code the way a merchant does
// (wordpress-fresh-site.sh), twice: on the wallet in NWC_URI, and on the
// strict test wallet (wordpress-strict-wallet.sh). Nothing here may skip: a
// missing NWC_URI, a missing LSC_URI_PRIMARY or a missing toolchain fails the
// gate. When all of it passes, the gate writes .release/live-gate.json for
// this version and this source, and `npm run release:stamp` refuses to date a
// release without it. The Live Wallet Gate workflow runs the same command on
// every release tag (.github/workflows/live-wallet.yml).
//
// The deterministic suites run against a test wallet and a test swap provider
// we wrote ourselves. The NWC_URI and LSC_URI steps are the run against
// services we did not write: the first swap step run found that FixedFloat's
// own host refuses the PHP and .NET clients' requests. The strict wallet step
// is the shop a real wallet cannot stand in for: a real wallet may accept a
// malformed request (Rizful has read `"params":[]` as no params since
// 2026-12-16), and the strict one refuses it.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LIVE_GATE_RECORD, sourceFingerprint, writeLiveGateRecord } from "../release/live-gate.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const version = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;

// Each step must print its proof line: the line it prints only after the
// wallet made an invoice and answered the reconcile scan. An exit code of 0
// is not enough, because a smoke that skips also exits 0. The first run of
// this gate passed its Ruby step that way, with no wallet call made.
//
// A fifth entry is how many times a step may run again after a failure. Only
// the swap steps have one: they change nothing at the provider, so a second
// try costs nothing. A wallet step is never repeated; each try is an invoice.
const swapStep = (engine, script) => [
  `Swap service, ${engine} engine`,
  "npm",
  ["run", "-s", script],
  new RegExp(
    `^Swap service answered the ${engine} engine: \\d+ provider\\(s\\), no order made\\.$`,
    "m",
  ),
  1,
];
const steps = [
  ["Node engine", "npm", ["run", "-s", "test:live:nwc"], /^Initial payment status: \w+/m],
  [
    "Ruby engine",
    "npm",
    ["run", "-s", "test:live:ruby:nwc"],
    /^Initial Ruby payment status via production reconcile: \w+/m,
  ],
  [
    "Python engine",
    "npm",
    ["run", "-s", "test:live:python:nwc"],
    /^Initial Python payment status via production reconcile: \w+/m,
  ],
  [
    "PHP engine",
    "npm",
    ["run", "-s", "test:live:php:nwc"],
    /^Initial PHP payment status via production reconcile: \w+/m,
  ],
  swapStep("Node", "test:live:swap"),
  swapStep("Ruby", "test:live:ruby:swap"),
  swapStep("Python", "test:live:python:swap"),
  swapStep("PHP", "test:live:php:swap"),
  [
    "A new WordPress shop",
    "bash",
    ["tools/live-nwc-test/wordpress-fresh-site.sh"],
    /^Fresh WordPress site: a new shop saved the wallet code, passed the doctor and made an invoice\.$/m,
  ],
  [
    "A new WordPress shop on the strict test wallet",
    "bash",
    ["tools/live-nwc-test/wordpress-strict-wallet.sh"],
    /^Strict test wallet: the new shop's requests were accepted by a wallet that refuses a malformed one\.$/m,
  ],
];

const before = sourceFingerprint(root);
const env = {
  ...process.env,
  OPENRECEIVE_LIVE_REQUIRED: "1",
  OPENRECEIVE_LIVE_CREATE_INVOICE: "1",
};
const passed = [];
for (const [name, command, args, proof, retries = 0] of steps) {
  console.log(`\n== Live wallet gate: ${name}`);
  const started = Date.now();
  let failure = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (attempt > 0) console.log(`   failed (${failure}); trying "${name}" once more`);
    const result = spawnSync(command, args, {
      cwd: root,
      env,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["inherit", "pipe", "inherit"],
    });
    process.stdout.write(result.stdout ?? "");
    failure =
      result.status !== 0
        ? `exit ${result.status ?? result.signal ?? result.error?.message}`
        : proof.test(result.stdout ?? "")
          ? null
          : `it exited 0 without printing its proof line, ${proof}: it skipped`;
    if (failure === null) break;
  }
  if (failure) {
    console.error(
      `\nLive wallet gate FAILED at "${name}" (${failure}). ` +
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
