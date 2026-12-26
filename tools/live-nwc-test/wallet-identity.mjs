#!/usr/bin/env node

// The first step of the live wallet gate: is the wallet behind NWC_URI really
// a Rizful wallet?
//
// Every step after this one proves that an engine and *a* wallet agree. That
// is not enough on its own. The test wallet this repository ships
// (OpenReceive.TestkitNwc) answers on Rizful's public relay too, so its code
// looks like a Rizful code, relay and all, and a gate run with it would pass
// and prove nothing. The PHP client was checked that way before 0.6.8, on the
// test wallet over Rizful's relay, and no Rizful wallet accepted the release.
//
// So this asks the wallet itself. A Rizful wallet's get_info carries its
// Lightning address on rizful.com and says it is on mainnet; the test wallet
// has no such address. The code must also be receive-only: the gate's code
// lives in a GitHub environment, and one that can spend does not belong there.
//
// Read-only: one get_info, no invoice. The code and the address are never
// printed. With NWC_URI unset it skips with one clear line, like the other
// live smokes; OPENRECEIVE_LIVE_REQUIRED=1 turns that skip into a failure.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NWCClient } from "@getalby/sdk/nwc";
import { redactNwcUri } from "@openreceive/core";
import { walletIdentityProblem } from "./wallet-identity-rule.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
try {
  process.loadEnvFile(path.join(root, ".env"));
} catch (error) {
  if (error?.code !== "ENOENT") throw error;
}

const nwc = process.env.NWC_URI?.trim();
if (!nwc) {
  const required = process.env.OPENRECEIVE_LIVE_REQUIRED === "1";
  const line = "NWC_URI is not set; the wallet identity check did not run.";
  if (required) console.error(line);
  else console.log(line);
  process.exit(required ? 1 : 0);
}

const redact = (text) =>
  text
    .replace(/nostr\+walletconnect:\/\/[^\s"'`<>]+/g, (uri) => {
      try {
        return redactNwcUri(uri);
      } catch {
        return "[REDACTED]";
      }
    })
    .replace(/([?&]secret=)[^&\s"'`<>]+/g, "$1[REDACTED]");

const TIMEOUT_MS = 20_000;
const client = new NWCClient({ nostrWalletConnectUrl: nwc });
let timer;
try {
  const info = await Promise.race([
    client.getInfo(),
    new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`the wallet did not answer get_info in ${TIMEOUT_MS / 1000} s`)),
        TIMEOUT_MS,
      );
    }),
  ]);
  const problem = walletIdentityProblem(info);
  if (problem) {
    console.error(`Wallet identity: ${problem}`);
    process.exit(1);
  }
  console.log("Wallet identity: a receive-only Rizful wallet on mainnet.");
  process.exit(0);
} catch (error) {
  console.error(
    `Wallet identity: ${redact(error instanceof Error ? error.message : String(error))}`,
  );
  process.exit(1);
} finally {
  clearTimeout(timer);
}
