// The live wallet gate's record, and the check `release:stamp` makes of it.
// The gate is the one run against services we did not write, so the ways it
// can pass without proof are tested here: a step that printed a status other
// than `pending`, a record left by a gate with fewer steps, and a change to
// the gate's own source after it passed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { LIVE_GATE_CHECKS, LIVE_GATE_STEPS } from "../tools/live-nwc-test/gate-steps.mjs";
import {
  LIVE_GATE_SOURCE,
  liveGateProblem,
  sourceFingerprint,
  writeLiveGateRecord,
} from "../tools/release/live-gate.mjs";

const WALLET_LINES = {
  "Node engine": "Initial payment status",
  "Ruby engine": "Initial Ruby payment status via production reconcile",
  "Python engine": "Initial Python payment status via production reconcile",
  "PHP engine": "Initial PHP payment status via production reconcile",
};

test("a wallet step's proof is `pending`: a scan that did not finish is not a pass", () => {
  for (const [name, line] of Object.entries(WALLET_LINES)) {
    const step = LIVE_GATE_STEPS.find(([stepName]) => stepName === name);
    assert.ok(step, `${name}: no such step`);
    const [, , , proof, retries] = step;
    assert.ok(proof.test(`Created invoice\n${line}: pending\nDone\n`), `${name}: pending`);
    for (const status of ["scan_incomplete", "expired", "failed", "settled", "pending_ish", ""]) {
      assert.ok(!proof.test(`${line}: ${status}\n`), `${name}: "${status}" passed as proof`);
    }
    // Each try is an invoice on a real wallet.
    assert.equal(retries, 0, `${name}: a wallet step is never repeated`);
  }
});

test("no proof line matches a step that skipped or was turned away", () => {
  const skipped = [
    "NWC_URI is not set; skipping PHP live NWC smoke test.",
    "LSC_URI_PRIMARY is not set; skipping the swap service check.",
    "Swap service answered the PHP engine: 0 provider(s), an order made.",
    "Fresh WordPress site: skipped",
  ].join("\n");
  for (const [name, , , proof] of LIVE_GATE_STEPS) {
    assert.ok(!proof.test(skipped), `${name}: a skip line passed as proof`);
    assert.ok(proof.flags.includes("m"), `${name}: the proof must match one whole line`);
    assert.ok(proof.source.startsWith("^") && proof.source.endsWith("$"), `${name}: unanchored`);
  }
  assert.equal(new Set(LIVE_GATE_CHECKS).size, LIVE_GATE_CHECKS.length, "step names are unique");
});

function repository() {
  const root = mkdtempSync(path.join(tmpdir(), "openreceive-live-gate-"));
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-q");
  for (const folder of LIVE_GATE_SOURCE) {
    mkdirSync(path.join(root, folder), { recursive: true });
    writeFileSync(path.join(root, folder, "file.txt"), `${folder}\n`);
  }
  git("add", "-A");
  git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", "x");
  return root;
}

const passingRecord = (root, checks = LIVE_GATE_CHECKS) => ({
  version: "9.9.9",
  fingerprint: sourceFingerprint(root),
  passed_at: "2026-12-17T00:00:00.000Z",
  checks: checks.map((name) => ({ name, seconds: 1 })),
});

test("release:stamp takes a record only when every step of today's gate passed on this source", () => {
  const root = repository();
  try {
    assert.match(liveGateProblem(root, "9.9.9"), /has not run/);

    writeLiveGateRecord(root, passingRecord(root));
    assert.equal(liveGateProblem(root, "9.9.9"), null);
    assert.match(liveGateProblem(root, "9.9.10"), /last passed for 9\.9\.9/);

    // A record from before a step was added: same version, same source.
    writeLiveGateRecord(root, passingRecord(root, LIVE_GATE_CHECKS.slice(0, -1)));
    assert.match(liveGateProblem(root, "9.9.9"), /lacks 1 of its \d+ steps .*strict test wallet/);
    writeLiveGateRecord(root, { ...passingRecord(root), checks: undefined });
    assert.match(liveGateProblem(root, "9.9.9"), /lacks \d+ of its \d+ steps/);

    // A change to any folder the gate depends on, the gate's own steps included.
    for (const folder of LIVE_GATE_SOURCE) {
      writeLiveGateRecord(root, passingRecord(root));
      assert.equal(liveGateProblem(root, "9.9.9"), null, folder);
      writeFileSync(path.join(root, folder, "added.txt"), "new\n");
      assert.match(liveGateProblem(root, "9.9.9"), /changed after the live wallet gate passed/);
    }

    // Stamping a changelog is the step after the gate, and does not undo it.
    writeLiveGateRecord(root, passingRecord(root));
    writeFileSync(path.join(root, "packages", "CHANGELOG.md"), "## 9.9.9 - 2026-12-17\n");
    execFileSync("git", ["add", "-A"], { cwd: root });
    const before = sourceFingerprint(root);
    writeFileSync(path.join(root, "packages", "CHANGELOG.md"), "## 9.9.9 - 2026-12-18\n");
    assert.equal(sourceFingerprint(root), before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the gate's own folder is part of what it vouches for", () => {
  assert.ok(LIVE_GATE_SOURCE.includes("tools/live-nwc-test"));
  assert.ok(LIVE_GATE_SOURCE.includes("packages"));
});
