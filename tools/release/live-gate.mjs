// The record the live wallet gate leaves, and the check `release:stamp` makes
// of it. A release is stamped only after the engines and a brand-new shop
// have talked to a real wallet from this exact source: 0.6.8 through 0.6.10
// shipped a PHP client no Rizful wallet accepted, and the live smoke that
// fails on it in eight seconds was optional and was not run.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export const LIVE_GATE_RECORD = ".release/live-gate.json";
export const LIVE_GATE_COMMAND = "npm run test:live:gate";

/**
 * A hash of the source under packages/ as it is on disk: the committed tree,
 * the uncommitted changes to it, and files not yet added. Changelogs are left
 * out, because stamping them is the step after the gate.
 */
export function sourceFingerprint(root) {
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 512 * 1024 * 1024 });
  const hash = createHash("sha256");
  hash.update(git("rev-parse", "HEAD:packages"));
  hash.update(git("diff", "HEAD", "--", "packages", ":(exclude,glob)**/CHANGELOG.md"));
  const untracked = git("ls-files", "--others", "--exclude-standard", "-z", "--", "packages")
    .split("\0")
    .filter(Boolean)
    .sort();
  for (const file of untracked) {
    hash.update(`${file}\0`);
    hash.update(readFileSync(path.join(root, file)));
  }
  return hash.digest("hex");
}

export function writeLiveGateRecord(root, record) {
  const file = path.join(root, LIVE_GATE_RECORD);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
  return file;
}

/**
 * Why this source may not be stamped as `version`, or null when the gate
 * passed for it.
 */
export function liveGateProblem(root, version) {
  const file = path.join(root, LIVE_GATE_RECORD);
  if (!existsSync(file)) {
    return `the live wallet gate has not run (no ${LIVE_GATE_RECORD}).`;
  }
  let record;
  try {
    record = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return `${LIVE_GATE_RECORD} is not readable.`;
  }
  if (record.version !== version) {
    return `the live wallet gate last passed for ${record.version}, not ${version}.`;
  }
  if (record.fingerprint !== sourceFingerprint(root)) {
    return `packages/ changed after the live wallet gate passed (${record.passed_at}).`;
  }
  return null;
}
