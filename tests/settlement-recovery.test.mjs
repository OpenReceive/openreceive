import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  createHost,
  createSqlPayments,
  paymentsSchemaSql,
  maybeReconcilePayments,
} from "../packages/js/http/src/index.ts";
import { scanPaymentSlice } from "../packages/js/core/src/payment-scan.ts";
import {
  ABSENCE_REQUEUE_LIMIT,
  ABSENCE_REQUEUE_LOOKBACK_SECONDS,
} from "../packages/js/http/src/payment-rows.ts";
import { ABSENCE_REPAIR_RETRY_SECONDS } from "../packages/js/http/src/reconcile-gate.ts";
import { resolveSqlAdapter } from "../packages/js/http/src/sql-adapters.ts";
import { memoryPaymentsDb } from "./helpers/factories.mjs";
const hash = "a".repeat(64);
const input = {
  reference: "order",
  paymentHash: hash,
  checkout: {
    reference: "order",
    paymentHash: hash,
    bolt11: "lnbc-test",
    amountMsats: 1000,
    createdAt: 1000,
    expiresAt: 2800,
    fiatQuote: null,
  },
};
const swapData = {
  version: 1,
  providerOrder: {
    provider: "test",
    provider_order_id: "test",
    provider_token: "test-private",
    pay_in_asset: "USDT_TRON",
    expires_at: 1600,
  },
};

for (const scenario of JSON.parse(
  readFileSync("spec/test-vectors/attempt-reconciliation.json", "utf8"),
).snapshot_cases) {
  test(`saved snapshot: ${scenario.name}`, async () => {
    const db = memoryPaymentsDb();
    const clock = () => scenario.observed_at;
    const host = createHost({
      db,
      clock,
      amountFor: () => ({ sats: 1 }),
      onPaid: () => assert.fail("no payment"),
    });
    await host.payments.commitAttempt({ ...input, swapData });
    await maybeReconcilePayments({
      host,
      clock,
      service: {
        scanPaymentSlice: (args) =>
          scanPaymentSlice({
            ...args,
            clock,
            client: { listTransactions: async () => ({ transactions: [] }) },
          }),
      },
    });
    assert.equal(
      (await host.payments.listForReference("order"))[0].status,
      scenario.expected?.status ?? "pending",
    );
  });
}

test("legacy snake_case checkout deadlines remain reconcilable without extending deposit reuse", async () => {
  const db = memoryPaymentsDb();
  const clock = () => 2500;
  const host = createHost({
    db,
    clock,
    amountFor: () => ({ sats: 1 }),
    onPaid: () => assert.fail("no payment"),
  });
  await host.payments.commitAttempt({ ...input, swapData });
  const checkout = { ...input.checkout, expires_at: 2800, created_at_source: "wallet" };
  delete checkout.expiresAt;
  db.prepare("UPDATE openreceive_payments SET checkout_data = ?").run(JSON.stringify(checkout));
  assert.equal((await host.payments.findPendingAttempt(hash)).expiresAt, 2800);
  assert.equal((await host.payments.findPendingAttempt(hash)).createdAtSource, "wallet");
  await maybeReconcilePayments({
    host,
    clock,
    service: {
      scanPaymentSlice: (args) =>
        scanPaymentSlice({
          ...args,
          clock,
          client: { listTransactions: async () => ({ transactions: [] }) },
        }),
    },
  });
  const row = await host.payments.findByPaymentHash(hash);
  assert.equal(row.status, "pending");
  assert.equal(row.expiresAt, 1600);
  db.prepare("UPDATE openreceive_payments SET checkout_data = ?").run(
    JSON.stringify({ expires_at: "bad", provider_token: "test-private" }),
  );
  await assert.rejects(host.payments.findPendingAttempt(hash), (error) => {
    assert.match(error.message, new RegExp(`checkout_data.*${hash}`));
    assert.ok(!error.message.includes("test-private"));
    return true;
  });
  db.close();
});

test("dry-run recovery distinguishes early closures and attention, audits only reviewed requeue", async () => {
  const db = memoryPaymentsDb();
  const repository = createSqlPayments(db, { clock: () => 5000 });
  await repository.commitAttempt({ ...input, swapData });
  db.prepare(
    "UPDATE openreceive_payments SET status = 'expired', status_reason = 'not_found_after_expiry', updated_at = 2500",
  ).run();
  const report = await repository.listRepairCandidates();
  assert.equal(report.candidates.length, 1);
  assert.equal(report.candidates[0].category, "early_swap_closure");
  assert.ok(!JSON.stringify(report).includes("test-private"));
  assert.equal((await repository.listForReference("order"))[0].status, "expired");
  const selected = {
    paymentHash: hash,
    expectedStatus: "expired",
    expectedUpdatedAt: 2500,
    reason: "Reviewed wallet deadline",
  };
  assert.equal(await repository.requeueAttempt({ ...selected, expectedUpdatedAt: 2499 }), false);
  assert.equal(await repository.requeueAttempt(selected), true);
  assert.equal(await repository.requeueAttempt(selected), false);
  db.prepare(
    "UPDATE openreceive_payments SET status='expired', status_reason='not_found_after_expiry', updated_at=2500",
  ).run();
  assert.equal(
    await repository.requeueAttempt(selected),
    false,
    "the selected decision remains consumed even if a clock repeats its version",
  );
  db.prepare(
    "UPDATE openreceive_payments SET status='pending', status_reason='operator_requeued', updated_at=5000",
  ).run();
  const audit = db
    .prepare("SELECT value FROM openreceive_meta WHERE key LIKE 'payment_repair:%'")
    .all();
  assert.equal(audit.length, 1);
  assert.equal(JSON.parse(audit[0].value).statusReason, "not_found_after_expiry");
  assert.ok(!JSON.stringify(audit).includes("test-private"));
  await repository.markPaidOnce({ paymentHash: hash, paidAt: 2600 }, () => {});
  assert.equal(await repository.requeueAttempt(selected), false);
  assert.equal((await repository.listForReference("order"))[0].status, "settled");
});

test("attention requires explicit requeue and a settled sibling prevents duplicate fulfillment", async () => {
  const db = memoryPaymentsDb();
  const repository = createSqlPayments(db, { clock: () => 5000 });
  await repository.commitAttempt(input);
  const siblingHash = "b".repeat(64);
  await repository.commitAttempt({
    ...input,
    paymentHash: siblingHash,
    checkout: { ...input.checkout, paymentHash: siblingHash },
  });
  db.prepare(
    "UPDATE openreceive_payments SET status='attention', status_reason='unsettled_after_expiry', updated_at=3700 WHERE payment_hash=?",
  ).run(hash);
  let fulfilled = 0;
  assert.equal(
    await repository.markPaidOnce({ paymentHash: hash, paidAt: 3900 }, () => {
      fulfilled++;
    }),
    false,
  );
  await repository.markPaidOnce({ paymentHash: siblingHash, paidAt: 4000 }, () => {
    fulfilled++;
  });
  assert.equal(
    await repository.requeueAttempt({
      paymentHash: hash,
      expectedStatus: "attention",
      expectedUpdatedAt: 3700,
      reason: "Reviewed later wallet finality",
    }),
    true,
  );
  await repository.markPaidOnce({ paymentHash: hash, paidAt: 3900 }, () => {
    fulfilled++;
  });
  assert.equal(fulfilled, 1);
  assert.ok((await repository.listForReference("order")).every((row) => row.status === "settled"));
});

const orderedHash = (n) => n.toString(16).padStart(64, "0");

/** Closes an attempt the way a pass of 0.6.9 did when its window left the payment out. */
async function closeAsNotFound(
  repository,
  n,
  createdAt,
  createdAtSource = "wallet",
  reason = "not_found_after_expiry",
) {
  const paymentHash = orderedHash(n);
  await repository.commitAttempt({
    reference: `order-${n}`,
    paymentHash,
    checkout: {
      reference: `order-${n}`,
      paymentHash,
      bolt11: `lnbc-test-${n}`,
      amountMsats: 1000,
      createdAt,
      createdAtSource,
      expiresAt: createdAt + 600,
      fiatQuote: null,
    },
  });
  await repository.recordReconciliation({
    paymentHash,
    status: "expired",
    observedAt: createdAt + 1_600,
    reason,
  });
  return paymentHash;
}

const statusOf = async (repository, paymentHash) => {
  const row = await repository.findByPaymentHash(paymentHash);
  return [row.status, row.statusReason];
};

// Issue #210: an attempt closed as not found while its payment sat in the
// wallet is asked about again, once per database, when the engine upgrades.
test("attempts closed as not found are rescanned once", async (t) => {
  const db = memoryPaymentsDb();
  let now = 10_000_000;
  const clock = () => now;
  const recent = now - 86_400;
  const repository = createSqlPayments(db, { clock });
  const paid = await closeAsNotFound(repository, 1, recent);
  const unpaid = await closeAsNotFound(repository, 2, recent + 5);
  const hostTimed = await closeAsNotFound(repository, 3, recent + 10, "host");
  const walletSaidExpired = await closeAsNotFound(
    repository,
    4,
    recent + 15,
    "wallet",
    "wallet_reported_expired",
  );
  const tooOld = await closeAsNotFound(repository, 5, now - ABSENCE_REQUEUE_LOOKBACK_SECONDS - 1);
  assert.equal(await repository.absenceClosuresRequeued(), false);

  // The payment landed 75 seconds after the invoice was made; the wallet lists it by that time.
  const row = { payment_hash: paid, created_at: recent, settled_at: recent + 75 };
  let calls = 0;
  const client = {
    async listTransactions(request) {
      calls++;
      const inside =
        request.unpaid !== true &&
        request.from <= row.settled_at &&
        row.settled_at <= (request.until ?? Number.MAX_SAFE_INTEGER);
      return { transactions: (inside ? [row] : []).slice(request.offset, request.offset + 20) };
    },
  };
  const service = { scanPaymentSlice: (args) => scanPaymentSlice({ ...args, clock, client }) };
  const fulfilled = [];
  // A host per pass, as a restarted process has: only the database says the repair ran.
  const pass = () =>
    maybeReconcilePayments({
      host: createHost({
        db,
        clock,
        amountFor: () => ({ sats: 1 }),
        onPaid: (event) => fulfilled.push(event.reference),
      }),
      clock,
      service,
    });
  const info = t.mock.method(console, "info", () => {});
  assert.equal((await pass()).reason, "ran");

  assert.equal(await repository.absenceClosuresRequeued(), true);
  assert.deepEqual(fulfilled, ["order-1"], "the late payment is fulfilled once");
  const settled = await repository.findByPaymentHash(paid);
  assert.deepEqual([settled.status, settled.paidAt], ["settled", recent + 75]);
  assert.deepEqual(
    await statusOf(repository, unpaid),
    ["expired", "not_found_after_expiry"],
    "an unpaid attempt closes again",
  );
  for (const [paymentHash, reason] of [
    [hostTimed, "not_found_after_expiry"],
    [walletSaidExpired, "wallet_reported_expired"],
    [tooOld, "not_found_after_expiry"],
  ])
    assert.deepEqual(
      await statusOf(repository, paymentHash),
      ["expired", reason],
      "left as it was",
    );
  assert.deepEqual(
    info.mock.calls.map((call) => call.arguments[0]),
    [
      "[openreceive] payment.reconcile.requeued: 2 attempts closed as not found are checked against the wallet again",
    ],
  );
  assert.deepEqual(
    JSON.parse(
      db.prepare("SELECT value FROM openreceive_meta WHERE key = 'absence_closures_requeued'").get()
        .value,
    ),
    { requeued_at: now, requeued: 2 },
  );

  // Once per database: nothing is pending, so later passes ask the wallet nothing.
  const before = calls;
  now += 60;
  assert.deepEqual(await pass(), { reason: "no_pending" });
  assert.equal(await repository.requeueAbsenceClosures(now), 0);
  assert.equal(calls, before);
  assert.deepEqual(await statusOf(repository, unpaid), ["expired", "not_found_after_expiry"]);
  assert.deepEqual(fulfilled, ["order-1"]);
  assert.equal(info.mock.callCount(), 1);
  db.close();
});

test("the rescan repair takes the newest attempts and marks an empty ledger done", async () => {
  const now = 10_000_000;
  const clock = () => now;
  const emptyDb = memoryPaymentsDb();
  const empty = createHost({
    db: emptyDb,
    clock,
    amountFor: () => ({ sats: 1 }),
    onPaid: () => assert.fail("no payment"),
  });
  let asked = 0;
  const client = {
    async listTransactions() {
      asked++;
      return { transactions: [] };
    },
  };
  const service = { scanPaymentSlice: (args) => scanPaymentSlice({ ...args, clock, client }) };
  assert.deepEqual(await maybeReconcilePayments({ host: empty, clock, service }), {
    reason: "no_pending",
  });
  assert.equal(
    await empty.payments.absenceClosuresRequeued(),
    true,
    "a ledger with nothing to repair is marked done by its first pass",
  );
  assert.equal(asked, 0);
  assert.notEqual(
    await empty.payments.claimReconcileGate({ now, intervalSeconds: 60 }),
    null,
    "the repair leaves the scan gate alone",
  );
  emptyDb.close();

  const db = memoryPaymentsDb();
  const repository = createSqlPayments(db, { clock });
  const hashes = [];
  for (let n = 0; n < ABSENCE_REQUEUE_LIMIT + 2; n++)
    hashes.push(await closeAsNotFound(repository, n, now - 86_400 + n));
  assert.equal(await repository.requeueAbsenceClosures(now), ABSENCE_REQUEUE_LIMIT);
  const statuses = [];
  for (const paymentHash of hashes) statuses.push((await statusOf(repository, paymentHash))[0]);
  assert.deepEqual(
    statuses,
    ["expired", "expired", ...Array.from({ length: ABSENCE_REQUEUE_LIMIT }, () => "pending")],
    "the newest are taken",
  );
  assert.deepEqual(await statusOf(repository, hashes[2]), ["pending", "requeued_for_rescan"]);
  assert.equal(await repository.requeueAbsenceClosures(now), 0, "never twice");
  db.close();
});

test("a failed rescan repair never stops the pass and is tried again after a minute", async (t) => {
  const db = memoryPaymentsDb();
  let now = 10_000_000;
  const clock = () => now;
  const sql = createSqlPayments(db, { clock });
  const closed = await closeAsNotFound(sql, 1, now - 86_400);
  const live = orderedHash(2);
  await sql.commitAttempt({
    reference: "order-2",
    paymentHash: live,
    checkout: {
      reference: "order-2",
      paymentHash: live,
      bolt11: "lnbc-test-2",
      amountMsats: 1000,
      createdAt: now,
      createdAtSource: "wallet",
      expiresAt: now + 3_600,
      fiatQuote: null,
    },
  });
  let failures = 1;
  const asked = [];
  // A repository object of its own, as a custom repository that adds the repair would be.
  const payments = {
    listForReference: (reference) => sql.listForReference(reference),
    findByPaymentHash: (paymentHash) => sql.findByPaymentHash(paymentHash),
    listReconcilableAttempts: (after) => sql.listReconcilableAttempts(after),
    commitAttempt: (input) => sql.commitAttempt(input),
    recordReconciliation: (transition) => sql.recordReconciliation(transition),
    recordSettlementWithFulfillment: (settlement, fulfill) =>
      sql.recordSettlementWithFulfillment(settlement, fulfill),
    claimReconcileGate: (input) => sql.claimReconcileGate(input),
    checkpointReconcileGate: (input) => sql.checkpointReconcileGate(input),
    absenceClosuresRequeued: () => {
      asked.push("ran?");
      return sql.absenceClosuresRequeued();
    },
    requeueAbsenceClosures: async (at) => {
      asked.push("run");
      if (failures-- > 0) throw new Error("database is away");
      return sql.requeueAbsenceClosures(at);
    },
  };
  const host = createHost({
    payments,
    clock,
    amountFor: () => ({ sats: 1 }),
    onPaid: () => assert.fail("no payment"),
  });
  let walks = 0;
  const service = {
    scanPaymentSlice: (args) => {
      walks++;
      return scanPaymentSlice({
        ...args,
        clock,
        client: { listTransactions: async () => ({ transactions: [] }) },
      });
    },
  };
  const pass = async () => (await maybeReconcilePayments({ host, clock, service })).reason;
  const warn = t.mock.method(console, "warn", () => {});
  const info = t.mock.method(console, "info", () => {});

  assert.equal(await pass(), "ran", "the pass runs although its repair failed");
  assert.equal(walks, 1);
  assert.deepEqual(asked, ["ran?", "run"]);
  assert.deepEqual(
    warn.mock.calls.map((call) => call.arguments[0]),
    ["[openreceive] requeueing attempts closed as not found failed (will retry): database is away"],
  );
  assert.equal(await sql.absenceClosuresRequeued(), false);
  assert.deepEqual(await statusOf(sql, closed), ["expired", "not_found_after_expiry"]);

  // The passes are four seconds apart: the scan gate's own interval is three.
  now += ABSENCE_REPAIR_RETRY_SECONDS - 4;
  assert.equal(await pass(), "ran");
  assert.deepEqual(asked, ["ran?", "run"], "not tried again inside the minute");

  now += 4;
  assert.equal(await pass(), "ran");
  assert.deepEqual(asked, ["ran?", "run", "ran?", "run"], "tried again after it");
  assert.equal(await sql.absenceClosuresRequeued(), true);
  assert.equal(info.mock.callCount(), 1);
  assert.equal(warn.mock.callCount(), 1);
  // Asked about again, not found again: closed again by a pass at this time.
  assert.deepEqual(await statusOf(sql, closed), ["expired", "not_found_after_expiry"]);
  assert.equal(
    db.prepare("SELECT updated_at FROM openreceive_payments WHERE payment_hash = ?").get(closed)
      .updated_at,
    now,
  );

  now += 10 * ABSENCE_REPAIR_RETRY_SECONDS;
  assert.equal(await pass(), "ran");
  assert.equal(asked.length, 4, "after one success it is never called again");
  assert.deepEqual(await statusOf(sql, live), ["pending", null]);
  db.close();
});

test("the rescan repair skips an unreadable row and no other failure", async () => {
  const db = memoryPaymentsDb();
  const now = 10_000_000;
  const repository = createSqlPayments(db, { clock: () => now });
  const readable = await closeAsNotFound(repository, 1, now - 86_400);
  const unreadable = await closeAsNotFound(repository, 2, now - 86_400 + 5);
  db.prepare("UPDATE openreceive_payments SET checkout_data = '{' WHERE payment_hash = ?").run(
    unreadable,
  );
  assert.equal(await repository.requeueAbsenceClosures(now), 1);
  assert.deepEqual(await statusOf(repository, readable), ["pending", "requeued_for_rescan"]);
  assert.deepEqual(
    {
      ...db
        .prepare("SELECT status, status_reason FROM openreceive_payments WHERE payment_hash = ?")
        .get(unreadable),
    },
    { status: "expired", status_reason: "not_found_after_expiry" },
    "an unreadable row stays closed",
  );
  assert.equal(await repository.absenceClosuresRequeued(), true);
  db.close();

  // A database error is not a row to skip: it ends the run before the marker
  // is written, and the next run requeues what is still closed.
  const flakyDb = memoryPaymentsDb();
  const adapter = resolveSqlAdapter(flakyDb);
  let failing = false;
  const flaky = createSqlPayments(
    {
      dialect: adapter.dialect,
      query: adapter.query,
      transaction: (run) =>
        failing ? Promise.reject(new Error("lock wait timeout")) : adapter.transaction(run),
    },
    { clock: () => now },
  );
  const closed = await closeAsNotFound(flaky, 3, now - 86_400);
  failing = true;
  await assert.rejects(flaky.requeueAbsenceClosures(now), /lock wait timeout/);
  assert.equal(await flaky.absenceClosuresRequeued(), false);
  assert.deepEqual(await statusOf(flaky, closed), ["expired", "not_found_after_expiry"]);
  failing = false;
  assert.equal(await flaky.requeueAbsenceClosures(now), 1);
  assert.equal(await flaky.absenceClosuresRequeued(), true);
  assert.deepEqual(await statusOf(flaky, closed), ["pending", "requeued_for_rescan"]);
  flakyDb.close();
});

test("a repository without the rescan repair is passed over", async () => {
  const db = memoryPaymentsDb();
  const now = 10_000_000;
  const clock = () => now;
  const sql = createSqlPayments(db, { clock });
  const closed = await closeAsNotFound(sql, 1, now - 86_400);
  const host = createHost({
    payments: {
      listForReference: (reference) => sql.listForReference(reference),
      findByPaymentHash: (paymentHash) => sql.findByPaymentHash(paymentHash),
      listReconcilableAttempts: (after) => sql.listReconcilableAttempts(after),
      commitAttempt: (input) => sql.commitAttempt(input),
      recordReconciliation: (transition) => sql.recordReconciliation(transition),
      recordSettlementWithFulfillment: (settlement, fulfill) =>
        sql.recordSettlementWithFulfillment(settlement, fulfill),
      claimReconcileGate: (input) => sql.claimReconcileGate(input),
      checkpointReconcileGate: (input) => sql.checkpointReconcileGate(input),
    },
    clock,
    amountFor: () => ({ sats: 1 }),
    onPaid: () => assert.fail("no payment"),
  });
  const service = { scanPaymentSlice: () => assert.fail("nothing is pending") };
  assert.deepEqual(await maybeReconcilePayments({ host, clock, service }), {
    reason: "no_pending",
  });
  assert.equal(await sql.absenceClosuresRequeued(), false);
  assert.deepEqual(await statusOf(sql, closed), ["expired", "not_found_after_expiry"]);
  db.close();
});

test("a rescan repair that throws before it answers is tried again too", async (t) => {
  const db = memoryPaymentsDb();
  let now = 10_000_000;
  const clock = () => now;
  const sql = createSqlPayments(db, { clock });
  const closed = await closeAsNotFound(sql, 1, now - 86_400);
  let failures = 1;
  const host = createHost({
    payments: {
      listForReference: (reference) => sql.listForReference(reference),
      findByPaymentHash: (paymentHash) => sql.findByPaymentHash(paymentHash),
      listReconcilableAttempts: (after) => sql.listReconcilableAttempts(after),
      commitAttempt: (input) => sql.commitAttempt(input),
      recordReconciliation: (transition) => sql.recordReconciliation(transition),
      recordSettlementWithFulfillment: (settlement, fulfill) =>
        sql.recordSettlementWithFulfillment(settlement, fulfill),
      claimReconcileGate: (input) => sql.claimReconcileGate(input),
      checkpointReconcileGate: (input) => sql.checkpointReconcileGate(input),
      // Not async: the first call throws where it is made, as a synchronous driver does.
      absenceClosuresRequeued: () => {
        if (failures-- > 0) throw new Error("database is away");
        return sql.absenceClosuresRequeued();
      },
      requeueAbsenceClosures: (at) => sql.requeueAbsenceClosures(at),
    },
    clock,
    amountFor: () => ({ sats: 1 }),
    onPaid: () => assert.fail("no payment"),
  });
  const service = {
    scanPaymentSlice: (args) =>
      scanPaymentSlice({
        ...args,
        clock,
        client: { listTransactions: async () => ({ transactions: [] }) },
      }),
  };
  const warn = t.mock.method(console, "warn", () => {});
  t.mock.method(console, "info", () => {});
  assert.deepEqual(await maybeReconcilePayments({ host, clock, service }), {
    reason: "no_pending",
  });
  assert.equal(warn.mock.callCount(), 1);
  assert.deepEqual(await statusOf(sql, closed), ["expired", "not_found_after_expiry"]);

  now += ABSENCE_REPAIR_RETRY_SECONDS;
  assert.equal((await maybeReconcilePayments({ host, clock, service })).reason, "ran");
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(await sql.absenceClosuresRequeued(), true);
  assert.equal(
    db.prepare("SELECT updated_at FROM openreceive_payments WHERE payment_hash = ?").get(closed)
      .updated_at,
    now,
    "asked about again and closed again by this pass",
  );
  db.close();
});

for (const boundary of ["before", "after"])
  test(`process termination ${boundary} commit preserves atomic fulfillment across restart`, async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "openreceive-crash-"));
    const file = path.join(directory, "payments.db");
    let db = new DatabaseSync(file);
    db.exec(paymentsSchemaSql("sqlite"));
    db.exec("CREATE TABLE entitlements(reference TEXT PRIMARY KEY)");
    await createSqlPayments(db).commitAttempt(input);
    db.close();
    const child = fork(
      new URL("./helpers/settlement-crash.mjs", import.meta.url),
      [file, boundary],
      { execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "pipe", "ipc"] },
    );
    try {
      const [message] = await once(child, "message");
      assert.equal(message, `${boundary}_commit`);
      child.kill("SIGKILL");
      await once(child, "exit");
      db = new DatabaseSync(file);
      const repository = createSqlPayments(db);
      assert.equal(
        (await repository.listForReference("order"))[0].status,
        boundary === "before" ? "pending" : "settled",
      );
      const host = createHost({
        payments: repository,
        amountFor: () => ({ sats: 1 }),
        onPaid: async ({ reference, transaction }) =>
          transaction.query("INSERT INTO entitlements VALUES (?)", [reference]),
      });
      await host.onPaid({ paymentHash: hash, paidAt: 1050 });
      await host.onPaid({ paymentHash: hash, paidAt: 1050 });
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM entitlements").get().n, 1);
      db.close();
    } finally {
      child.kill("SIGKILL");
      rmSync(directory, { recursive: true, force: true });
    }
  });
