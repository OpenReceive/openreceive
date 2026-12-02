#!/usr/bin/env node
import { execFileSync } from "node:child_process";

const container = process.env.OPENRECEIVE_WP_CONTAINER ?? "openreceive-wp-test-wordpress-1";
// Plugin Check prints one JSON array per file and exits zero even for findings.
let output;
try {
  output = execFileSync(
    "docker",
    ["exec", "-u", "www-data", container, "wp", "plugin", "check", "openreceive", "--format=json"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
} catch (error) {
  const stderr = String(error?.stderr ?? error?.message ?? error).trim();
  console.error(
    `check:wordpress: failed running 'wp plugin check openreceive' in container '${container}'.\n` +
      `Ensure the WordPress testkit stack is running (compose.testkit.yml) with the Plugin Check plugin installed.\n` +
      `Detail: ${stderr}`,
  );
  process.exit(1);
}
process.stdout.write(output);
const findings = output
  .split("\n")
  .filter((line) => line.startsWith("["))
  .flatMap((line) => JSON.parse(line));
const errors = findings.filter((finding) => finding.type === "ERROR");
if (errors.length > 0) throw new Error(`Plugin Check reported ${errors.length} errors.`);
console.log(`Plugin Check: 0 errors, ${findings.length} warnings.`);
