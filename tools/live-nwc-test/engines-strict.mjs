#!/usr/bin/env node

// Every engine's wallet smoke against the strict test wallet: `npm run
// test:live:engines:strict`, which starts that wallet (strict-wallet.sh) and
// runs this with its code.
//
// The smokes and their proof lines are the live gate's own (gate-steps.mjs),
// so an engine added there is run here too. A real wallet may let a malformed
// request through; this one refuses it, for every engine and not only for the
// one a WordPress shop uses. This run has the wallet to itself, so the engines
// go at the same time.
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ENGINE_WALLET_STEPS } from "./gate-steps.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const control = process.env.OPENRECEIVE_STRICT_WALLET_CONTROL;
if (!process.env.NWC_URI || !control) {
  // Never the .env wallet: the smokes would fall back to it.
  console.error("engines-strict.mjs: run it through strict-wallet.sh, which sets NWC_URI.");
  process.exit(1);
}

const env = {
  ...process.env,
  OPENRECEIVE_LIVE_REQUIRED: "1",
  OPENRECEIVE_LIVE_CREATE_INVOICE: "1",
};

const run = ([name, command, args, proof]) =>
  new Promise((resolve) => {
    const child = spawn(command, args, { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let output = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
    child.on("error", (error) => resolve({ name, failure: error.message, output }));
    child.on("close", (code) => {
      const failure =
        code !== 0 ? `exit ${code}` : proof.test(stdout) ? null : `no proof line, ${proof}`;
      resolve({ name, failure, output });
    });
  });

const results = await Promise.all(ENGINE_WALLET_STEPS.map(run));
for (const { name, failure, output } of results) {
  console.log(`   ${name}: ${failure ?? "accepted"}`);
  if (failure) console.error(output.trimEnd().replace(/^/gm, "      "));
}
// Which wallet the engines used, asked of the wallet itself. A smoke that does
// not get NWC_URI reads the .env wallet and passes there: until 2026-12-26 the
// container wrappers for PHP, Ruby and Python dropped the code, and this run
// passed on the real wallet.
const response = await fetch(`${control}/invoices`);
const made = (await response.json()).length;
const refused = results.filter(({ failure }) => failure !== null);
if (refused.length > 0) {
  console.error(
    `Strict test wallet: ${refused.length} of ${results.length} engines failed (${refused.map(({ name }) => name).join(", ")}).`,
  );
  process.exit(1);
}
if (made < results.length) {
  console.error(
    `Strict test wallet: it made ${made} invoices for ${results.length} engines, so ${results.length - made} used another wallet. NWC_URI has to reach every engine's process.`,
  );
  process.exit(1);
}
console.log(`Strict test wallet: all ${results.length} engines made an invoice and found it.`);
