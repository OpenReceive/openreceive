#!/usr/bin/env node

// The read-only swap service check, Node engine: `npm run test:live:swap`.
//
// Every swap test in the deterministic suites runs against a swap provider we
// wrote ourselves (packages/dotnet/OpenReceive.FakeLsc), which answers
// whatever a client sends. This asks the provider in LSC_URI_PRIMARY (and
// LSC_URI_BACKUP) the two things a checkout asks before a payer picks a coin:
// the signed coin list, and one price. It never creates an order: no swap is
// requested and nothing is paid.
//
// Skips clearly when no LSC code is set; OPENRECEIVE_LIVE_REQUIRED=1 turns the
// skip into a failure (the release gate). The codes are never printed.
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createLscSwapProvidersFromEnvironment,
  readLscConnectionsFromEnvironment,
} from "../../packages/js/node/src/lsc-uri.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
try {
  process.loadEnvFile(path.join(root, ".env"));
} catch (error) {
  if (error?.code !== "ENOENT") throw error;
}

// 100,000 sats: above every listed coin's minimum when this was written, so
// the price read is normally a real one.
const PRICE_FOR_MSATS = 100_000_000;
// A price the provider declined for the amount or the pair is still an answer.
// Any other reason means the price could not be read at all.
const ANSWERED_WITHOUT_A_PRICE = new Set([
  "amount_too_small",
  "amount_too_large",
  "pair_temporarily_unavailable",
]);

let connections = [];
function redact(message) {
  let text = String(message);
  for (const { key, secret } of connections) {
    text = text.split(secret).join("[REDACTED]").split(key).join("[REDACTED]");
  }
  return text.replace(/lightning\+swapconnect:\/\/[^\s"'`<>]+/g, "[REDACTED]");
}

try {
  connections = readLscConnectionsFromEnvironment(process.env);
  if (connections.length === 0) {
    if (process.env.OPENRECEIVE_LIVE_REQUIRED === "1") {
      console.error(
        "LSC_URI_PRIMARY is not set, and OPENRECEIVE_LIVE_REQUIRED=1: the swap service check did not run.",
      );
      process.exit(1);
    }
    console.log("LSC_URI_PRIMARY is not set; skipping the swap service check.");
    process.exit(0);
  }

  const providers = createLscSwapProvidersFromEnvironment(process.env);
  console.log(
    "Node swap service check (read-only: the coin list and one price; no order is made).",
  );
  for (const [index, provider] of providers.entries()) {
    const assets = [...(await provider.supportedPayInAssets())].sort();
    if (assets.length === 0) throw new Error(`Swap provider ${index + 1} listed no coins.`);
    const asset = assets.includes("USDT_TRON") ? "USDT_TRON" : assets[0];
    const quote = await provider.quote({ payInAsset: asset, invoiceAmountMsats: PRICE_FOR_MSATS });
    if (!quote.available && !ANSWERED_WITHOUT_A_PRICE.has(quote.unavailable_reason)) {
      throw new Error(
        `Swap provider ${index + 1} gave no price for ${asset}: ${quote.unavailable_reason}.`,
      );
    }
    const price = quote.available ? "available" : `not available (${quote.unavailable_reason})`;
    console.log(
      `Swap provider ${index + 1} of ${providers.length}: ${assets.length} coins listed; price read for ${asset}: ${price}.`,
    );
  }
  console.log(
    `Swap service answered the Node engine: ${providers.length} provider(s), no order made.`,
  );
  process.exit(0);
} catch (error) {
  console.error(redact(error instanceof Error ? error.message : error));
  process.exit(1);
}
