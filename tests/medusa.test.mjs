import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  isOpenReceiveProvider,
  OPENRECEIVE_MEDUSA_ROUTE_PREFIX,
  openReceiveProviderId,
} from "../packages/js/medusa/src/index.ts";
import {
  currencyDigits,
  decimalAmount,
  eachPage,
  exactOrigins,
  formatAmount,
  isPayableStatus,
  logText,
  MAX_PLACE_ATTEMPTS,
  mayPlace,
  PLACE_RETRY_SECONDS,
  sessionIdOf,
  settledAttempt,
} from "../packages/js/medusa/src/logic.ts";

const packageDir = path.resolve(import.meta.dirname, "../packages/js/medusa");

// The provider id the guide's medusa-config produces, and the one test the
// storefront and the routes use to recognize the plugin's sessions.
test("the provider id and its test", () => {
  assert.equal(openReceiveProviderId(), "pp_openreceive_openreceive");
  assert.equal(openReceiveProviderId("lightning"), "pp_openreceive_lightning");
  assert.equal(isOpenReceiveProvider("pp_openreceive_openreceive"), true);
  assert.equal(isOpenReceiveProvider("pp_system_default"), false);
  assert.equal(isOpenReceiveProvider("pp_openreceivex_openreceive"), false);
  assert.equal(isOpenReceiveProvider(undefined), false);
  assert.equal(OPENRECEIVE_MEDUSA_ROUTE_PREFIX, "/store/openreceive");
});

// Medusa keeps amounts as decimals with more places than the currency has; a
// price must come out in the currency's minor units, rounded half up on the
// decimal string, never through a float.
test("a session's amount becomes a decimal string in the currency's minor units", () => {
  assert.equal(decimalAmount({ amount: 20 }, "EUR"), "20.00");
  assert.equal(decimalAmount({ raw_amount: { value: "10.335", precision: 20 } }, "USD"), "10.34");
  assert.equal(decimalAmount({ raw_amount: { value: "10.334" } }, "USD"), "10.33");
  assert.equal(decimalAmount({ raw_amount: { value: "0.005" }, amount: 99 }, "USD"), "0.01");
  assert.equal(decimalAmount({ amount: "1999.5" }, "JPY"), "2000");
  assert.equal(decimalAmount({ amount: 1.2345 }, "KWD"), "1.235");
  assert.equal(decimalAmount({ amount: 0 }, "USD"), null);
  assert.equal(decimalAmount({ amount: -5 }, "USD"), null);
  assert.equal(decimalAmount({ amount: "1e3" }, "USD"), null);
  assert.equal(decimalAmount({}, "USD"), null);
  assert.equal(currencyDigits("usd"), 2);
  assert.equal(currencyDigits("NOT-A-CURRENCY"), 2);
});

// Medusa's storeCors may hold patterns; OpenReceive lets a cross-site request
// through only from an exact origin. A trailing slash or a path never equals a
// browser's Origin header, so Medusa's own CORS refuses those entries too.
test("only exact origins from storeCors reach the cross-site allowlist", () => {
  assert.deepEqual(
    exactOrigins(
      "http://localhost:8000, https://shop.example.com,https://other.example.com/,/vercel\\.app$/,https://*.example.com,not a url,https://docs.medusajs.com/path",
    ),
    ["http://localhost:8000", "https://shop.example.com"],
  );
  assert.deepEqual(exactOrigins(undefined), []);
  assert.deepEqual(exactOrigins(""), []);
});

test("the session id comes from the session's data, then from Medusa's idempotency key", () => {
  assert.equal(
    sessionIdOf({ session_id: "payses_1" }, { idempotency_key: "payses_2" }),
    "payses_1",
  );
  assert.equal(sessionIdOf({}, { idempotency_key: "payses_2" }), "payses_2");
  assert.equal(sessionIdOf(undefined, undefined), undefined);
  assert.equal(sessionIdOf({ session_id: "" }, { idempotency_key: 7 }), undefined);
});

test("only an open session can be priced, and only a settled attempt counts as paid", () => {
  for (const status of ["pending", "requires_more", "error"])
    assert.equal(isPayableStatus(status), true);
  for (const status of ["authorized", "captured", "canceled", "pending_authorization", undefined]) {
    assert.equal(isPayableStatus(status), false);
  }
  const pending = { status: "pending", paymentHash: "a".repeat(64), paidAt: null };
  const settled = { status: "settled", paymentHash: "b".repeat(64), paidAt: 1_700_000_000 };
  assert.equal(settledAttempt([pending]), undefined);
  assert.equal(settledAttempt([pending, settled]), settled);
});

test("a refund's amount reads as a number in the log, whatever form Medusa passes", () => {
  assert.equal(formatAmount(5), "5");
  assert.equal(formatAmount("5.50"), "5.50");
  assert.equal(formatAmount({ numeric: 7 }), "7");
  assert.equal(formatAmount({ toJSON: () => 9 }), "9");
  assert.equal(formatAmount(undefined), "an amount");
});

// Medusa finds a plugin's routes, job and migration script only under
// .medusa/server/src, and the payment module loads the provider through the
// package export. The build writes there; these are its sources and wiring.
test("the plugin's files sit where Medusa loads them", () => {
  const manifest = JSON.parse(readFileSync(path.join(packageDir, "package.json"), "utf8"));
  assert.equal(
    manifest.exports["./providers/openreceive"],
    "./.medusa/server/src/providers/openreceive/index.js",
  );
  assert.ok(manifest.files.includes(".medusa/server"));
  assert.ok(manifest.peerDependenciesMeta["@medusajs/framework"].optional);
  const config = readFileSync(path.join(packageDir, "tsup.config.ts"), "utf8");
  for (const entry of [
    "api/store/openreceive/[segment]/route",
    "api/store/openreceive/[segment]/[action]/route",
    "jobs/openreceive-reconcile",
    "migration-scripts/openreceive-payment-tables",
    "providers/openreceive/index",
  ]) {
    assert.ok(config.includes(`"${entry}"`), `tsup builds ${entry}`);
    assert.ok(
      existsSync(path.join(packageDir, "src/medusa", `${entry}.ts`)),
      `source for ${entry}`,
    );
  }
  assert.ok(config.includes('outDir: ".medusa/server/src"'));
});

test("the sweep reads every page of a week's paid orders, not the first one", async () => {
  // 450 keys, 200 at a time: three reads, the last one short.
  const keys = Array.from({ length: 450 }, (_, n) => `k${String(n).padStart(4, "0")}`);
  const asked = [];
  const seen = [];
  await eachPage(
    200,
    async (after) => {
      asked.push(after);
      return keys.filter((key) => key > after).slice(0, 200);
    },
    (key) => key,
    async (rows) => {
      seen.push(...rows);
    },
  );
  assert.deepEqual(asked, ["", "k0199", "k0399"]);
  assert.deepEqual(seen, keys);

  // Nothing paid: one read, no visit. A full last page asks once more.
  let visits = 0;
  let reads = 0;
  const count = async () => {
    visits += 1;
  };
  await eachPage(200, async () => [], String, count);
  assert.equal(visits, 0);
  await eachPage(
    2,
    async (after) => {
      reads += 1;
      return ["a", "b"].filter((key) => key > after);
    },
    String,
    count,
  );
  assert.deepEqual([reads, visits], [2, 1]);

  // A page that does not move the key ends the sweep instead of repeating it.
  reads = 0;
  await eachPage(
    1,
    async () => {
      reads += 1;
      return ["same"];
    },
    String,
    count,
  );
  assert.equal(reads, 2);
});

// A paid session whose cart Medusa would not complete (the database was away,
// an item was out of stock) used to be given up for the life of the process
// after three tries. It is still reported after three, and then tried again
// every hour, so the order is placed once the cause is gone.
test("a paid session Medusa would not complete is tried again every hour", () => {
  const now = 1_800_000_000;
  assert.equal(mayPlace(undefined, now), true);
  assert.equal(mayPlace({ tries: MAX_PLACE_ATTEMPTS - 1, lastAt: now }, now), true);
  const stuck = { tries: MAX_PLACE_ATTEMPTS, lastAt: now };
  assert.equal(mayPlace(stuck, now), false);
  assert.equal(mayPlace(stuck, now + PLACE_RETRY_SECONDS - 1), false);
  assert.equal(mayPlace(stuck, now + PLACE_RETRY_SECONDS), true);
  assert.equal(mayPlace({ ...stuck, tries: 40 }, now + PLACE_RETRY_SECONDS), true);
  assert.equal(PLACE_RETRY_SECONDS, 3600);
});

// A wallet, relay or database error can carry a code. Medusa's log gets the
// same redaction as every other OpenReceive log line.
test("an error reaches Medusa's log without a wallet or provider code", () => {
  const secret = "c".repeat(64);
  const line = logText(
    new Error(
      `relay refused nostr+walletconnect://${"a".repeat(64)}?relay=wss%3A%2F%2Fr.example&secret=${secret} and lightning+swapconnect://swap.example?key=k123456&secret=s123456`,
    ),
  );
  assert.doesNotMatch(line, new RegExp(secret));
  assert.doesNotMatch(line, /s123456|k123456/);
  assert.match(line, /^relay refused \[REDACTED_NWC\] and \[REDACTED_LSC\]$/);
  assert.equal(logText("plain words"), "plain words");
  // Every error the runtime writes goes through it.
  const runtime = readFileSync(path.join(packageDir, "src/runtime.ts"), "utf8");
  assert.doesNotMatch(runtime, /error instanceof Error \? error\.message : String\(error\)/);
});

// A payer who paid two invoices of one session has two settled attempts. The
// first one paid the order; the second is kept as a duplicate. The session's
// data names the first.
test("the attempt that paid a session is the first settled one, not a duplicate", () => {
  const duplicate = {
    status: "settled",
    statusReason: "duplicate_settlement",
    paymentHash: "a".repeat(64),
    paidAt: 1_700_000_100,
  };
  const first = {
    status: "settled",
    statusReason: null,
    paymentHash: "b".repeat(64),
    paidAt: 1_700_000_000,
  };
  assert.equal(settledAttempt([duplicate, first]), first);
  assert.equal(settledAttempt([first, duplicate]), first);
  // Rows without the column (an older repository) still count as paid.
  assert.equal(
    settledAttempt([{ status: "settled", paymentHash: "c".repeat(64), paidAt: 1 }])?.paidAt,
    1,
  );
  assert.equal(settledAttempt([duplicate]), duplicate);
});
