import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createPaymentScanWindow, scanPaymentSlice } from "../packages/js/core/src/payment-scan.ts";
import {
  createHost,
  createSqlPayments,
  maybeReconcilePayments,
} from "../packages/js/http/src/index.ts";
import { memoryPaymentsDb } from "./helpers/factories.mjs";
const spec = JSON.parse(readFileSync("spec/test-vectors/reconcile-progress.json", "utf8"));
const hash = (n) => n.toString(16).padStart(64, "0");
const snapshot = (n, createdAt = 1000, createdAtSource = "wallet") => ({
  reference: `order-${n}`,
  paymentHash: hash(n),
  checkout: {
    reference: `order-${n}`,
    paymentHash: hash(n),
    bolt11: `lnbc-test-${n}`,
    amountMsats: 1000,
    createdAt,
    createdAtSource,
    expiresAt: 1600,
    fiatQuote: null,
  },
});
const silent = () => {};

function wallet(rows, cap = 20) {
  const calls = [];
  return {
    calls,
    async listTransactions(request) {
      calls.push(request);
      assert.equal(request.limit, 20);
      const filtered = rows.filter(
        (row) =>
          (request.from === undefined || row.created_at >= request.from) &&
          (request.until === undefined || row.created_at <= request.until),
      );
      return {
        transactions: filtered.slice(request.offset, request.offset + Math.min(cap, request.limit)),
      };
    },
  };
}
function service(client, clock) {
  return { scanPaymentSlice: (input) => scanPaymentSlice({ ...input, client, clock }) };
}

test(spec.vectors[0].name, async () => {
  const scenario = spec.vectors[0];
  const db = memoryPaymentsDb();
  let now = 1100;
  const clock = () => now;
  const repository = createSqlPayments(db, { clock });
  for (let n = 0; n < scenario.pending_count; n++) await repository.commitAttempt(snapshot(n));
  const client = wallet([
    { payment_hash: hash(scenario.paid_index), created_at: 1000, settled_at: 1050 },
  ]);
  const fulfilled = [];
  for (let pass = 0; pass < scenario.max_passes; pass++) {
    // Reconstruct repositories on every slice to prove process-local state is unnecessary.
    const host = createHost({
      db,
      clock,
      amountFor: () => ({ sats: 1 }),
      onPaid: (event) => fulfilled.push(event.reference),
    });
    const before = client.calls.length;
    await maybeReconcilePayments({ host, service: service(client, clock), clock, onError: silent });
    assert.ok(client.calls.length - before <= spec.max_pages);
    now += 12;
  }
  assert.deepEqual(fulfilled, [`order-${scenario.paid_index}`]);
});

for (const scenario of spec.vectors.slice(1, 3))
  test(scenario.name, async () => {
    const rows = Array.from({ length: scenario.history_rows }, (_, n) => ({
      payment_hash: hash(n),
      created_at: 1000,
      settled_at: 1050,
    }));
    const client = wallet(rows, scenario.page_size);
    const db = memoryPaymentsDb();
    let now = 2000;
    const clock = () => now;
    await createSqlPayments(db, { clock }).commitAttempt(snapshot(scenario.paid_index));
    let delivered = 0;
    for (let pass = 0; pass < scenario.max_passes; pass++) {
      const host = createHost({
        db,
        clock,
        amountFor: () => ({ sats: 1 }),
        onPaid: () => {
          delivered++;
        },
      });
      const before = client.calls.length;
      await maybeReconcilePayments({
        host,
        service: service(client, clock),
        clock,
        onError: silent,
      });
      assert.ok(client.calls.length - before <= spec.max_pages);
      const progress = db
        .prepare("SELECT value FROM openreceive_meta WHERE key = 'transaction_scan_gate'")
        .get().value;
      assert.ok(Buffer.byteLength(progress) <= spec.max_checkpoint_bytes);
      assert.ok(!progress.includes("settled_at"), "wallet payload is not persisted in progress");
      now += 12;
    }
    assert.equal(delivered, 1);
  });

test(spec.vectors[3].name, async () => {
  const scenario = spec.vectors[3];
  const rows = Array.from({ length: scenario.history_rows }, (_, n) => ({
    payment_hash: hash(n + 1),
    created_at: 1000,
  }));
  const client = wallet(rows);
  let window = createPaymentScanWindow(
    [{ payment_hash: hash(0), created_at: 1000, expires_at: 1600, created_at_source: "wallet" }],
    3000,
  );
  const checks = [];
  for (let pass = 0; pass < 4; pass++) {
    const result = await scanPaymentSlice({
      client,
      window: JSON.parse(JSON.stringify(window)),
      clock: () => 3000,
    });
    checks.push(...result.checks);
    window = result.window;
    if (result.outcome === "complete") break;
  }
  assert.deepEqual(checks, [], "resumed offsets never prove absence or expire the row");
});

test(spec.vectors[4].name, async () => {
  const db = memoryPaymentsDb();
  const a = createSqlPayments(db);
  const b = createSqlPayments(db);
  const old = await a.claimReconcileGate({ now: 1000, intervalSeconds: 2, leaseSeconds: 10 });
  assert.equal(await b.claimReconcileGate({ now: 1009, intervalSeconds: 2 }), null);
  const current = await b.claimReconcileGate({ now: 1011, intervalSeconds: 2 });
  assert.ok(current.token);
  assert.equal(
    await a.checkpointReconcileGate({
      claim: old,
      scheduler: { cursor: { created_at: 1, payment_hash: hash(0) }, windows: [] },
      now: 1011,
    }),
    false,
  );
  assert.equal(
    await b.checkpointReconcileGate({
      claim: current,
      scheduler: current.scheduler,
      now: 1011,
      release: true,
    }),
    true,
  );
});

test("legacy host-clock timestamps cannot hide a paid invoice beyond the overlap", async () => {
  const db = memoryPaymentsDb();
  const clock = () => 5000;
  const repository = createSqlPayments(db, { clock });
  await repository.commitAttempt(snapshot(1, 4000, undefined));
  db.prepare(
    "UPDATE openreceive_payments SET checkout_data = json_remove(checkout_data, '$.createdAtSource')",
  ).run();
  const client = wallet([{ payment_hash: hash(1), created_at: 1000, settled_at: 2000 }]);
  let delivered = 0;
  const host = createHost({
    db,
    clock,
    amountFor: () => ({ sats: 1 }),
    onPaid: () => {
      delivered++;
    },
  });
  await maybeReconcilePayments({ host, service: service(client, clock), clock, onError: silent });
  assert.equal(delivered, 1);
  assert.equal(client.calls[0].from, 0);
  assert.equal(client.calls[0].until, undefined);
});

test("positive finality commits before a later failed page, while unknown attempts stay pending", async () => {
  const db = memoryPaymentsDb();
  const clock = () => 3000;
  const host = createHost({ db, clock, amountFor: () => ({ sats: 1 }), onPaid: () => {} });
  await host.payments.commitAttempt(snapshot(1));
  await host.payments.commitAttempt(snapshot(2));
  let calls = 0;
  const client = {
    listTransactions: async () => {
      if (++calls === 1)
        return { transactions: [{ payment_hash: hash(1), created_at: 1000, settled_at: 1200 }] };
      throw new Error("later page unavailable");
    },
  };
  const result = await maybeReconcilePayments({
    host,
    service: service(client, clock),
    clock,
    onError: silent,
  });
  assert.equal(result.reason, "scan_failed");
  assert.equal((await host.payments.findByPaymentHash(hash(1))).status, "settled");
  assert.equal((await host.payments.findByPaymentHash(hash(2))).status, "pending");
  db.close();
});

test(spec.vectors[5].name, async () => {
  const scenario = spec.vectors[5];
  const db = memoryPaymentsDb();
  let now = 100_000;
  const clock = () => now;
  const repository = createSqlPayments(db, { clock });
  for (let n = 0; n < scenario.pending_count; n++)
    await repository.commitAttempt(snapshot(n, 1000 + n * scenario.creation_stride));
  const paidAt = 1000 + scenario.paid_index * scenario.creation_stride;
  let calls = 0;
  const client = {
    async listTransactions(request) {
      calls++;
      if (request.from < paidAt - 60) throw new Error("historical cohort unavailable");
      return {
        transactions: [
          { payment_hash: hash(scenario.paid_index), created_at: paidAt, settled_at: paidAt + 1 },
        ],
      };
    },
  };
  const paid = [];
  for (let pass = 0; pass < scenario.max_passes; pass++) {
    const host = createHost({
      db,
      clock,
      amountFor: () => ({ sats: 1 }),
      onPaid: (event) => paid.push(event.reference),
    });
    await maybeReconcilePayments({ host, service: service(client, clock), clock, onError: silent });
    now += 12;
  }
  assert.deepEqual(paid, [`order-${scenario.paid_index}`]);
  assert.equal(calls, scenario.max_passes);
  assert.equal((await repository.findByPaymentHash(hash(0))).status, "pending");
  db.close();
});

test(spec.vectors[7].name, async () => {
  const scenario = spec.vectors[7];
  const db = memoryPaymentsDb();
  let now = 2000,
    failures = scenario.failed_fulfillments;
  const clock = () => now;
  const repo = createSqlPayments(db, { clock });
  await repo.commitAttempt(snapshot(0));
  const client = wallet([{ payment_hash: hash(0), created_at: 1000, settled_at: 1001 }]);
  const paid = [];
  for (let pass = 0; pass < scenario.max_passes; pass++) {
    for (let n = 0; n < scenario.arrivals_per_pass; n++)
      await repo.commitAttempt(snapshot(1000 + pass * scenario.arrivals_per_pass + n, now));
    const host = createHost({
      db,
      clock,
      amountFor: () => ({ sats: 1 }),
      onPaid: (event) => {
        if (failures-- > 0) throw new Error("host rollback");
        paid.push(event.paymentHash);
      },
    });
    await maybeReconcilePayments({ host, service: service(client, clock), clock, onError: silent });
    now += 12;
  }
  assert.deepEqual(paid, [hash(0)]);
  assert.equal((await repo.findByPaymentHash(hash(0))).status, "settled");
  db.close();
});

test(spec.vectors[6].name, async () => {
  const scenario = spec.vectors[6];
  const db = memoryPaymentsDb();
  let now = scenario.coverage_started_at;
  const clock = () => now;
  const host = createHost({
    db,
    clock,
    amountFor: () => ({ sats: 1 }),
    onPaid: () => assert.fail("no payment"),
  });
  await host.payments.commitAttempt(snapshot(1, scenario.created_at));
  const client = {
    async listTransactions() {
      now = Math.max(now, scenario.completed_at);
      return { transactions: [] };
    },
  };
  const result = await maybeReconcilePayments({ host, service: service(client, clock), clock });
  assert.equal(result.checks[0].coverageStartedAt, scenario.coverage_started_at);
  assert.equal((await host.payments.findByPaymentHash(hash(1))).status, "pending");
  now = scenario.next_scan_at;
  await maybeReconcilePayments({ host, service: service(client, clock), clock });
  assert.equal((await host.payments.findByPaymentHash(hash(1))).status, "expired");
  db.close();
});

for (const scenario of spec.vectors.filter((vector) => "pages_before_deadline" in vector))
  for (const source of scenario.created_at_sources ?? ["wallet"])
    test(`${scenario.name} (${source}-timed)`, async () => {
      const rows = Array.from({ length: scenario.history_rows }, (_, n) => ({
        payment_hash: hash(n + 1),
        created_at: 1000,
        settled_at: 1050,
      }));
      rows[scenario.paid_index].payment_hash = hash(0);
      const db = memoryPaymentsDb();
      let now = 2000;
      const clock = () => now;
      await createSqlPayments(db, { clock }).commitAttempt(snapshot(0, 1000, source));
      let answered = 0;
      const client = {
        async listTransactions(request, options) {
          if (++answered > scenario.pages_before_deadline)
            // Still in flight at the slice deadline; it ends only when aborted.
            return new Promise((_, reject) =>
              options.signal.addEventListener("abort", () => reject(options.signal.reason)),
            );
          return { transactions: rows.slice(request.offset, request.offset + scenario.page_size) };
        },
      };
      const paid = [];
      for (let pass = 0; pass < scenario.max_passes; pass++) {
        answered = 0;
        const host = createHost({
          db,
          clock,
          amountFor: () => ({ sats: 1 }),
          onPaid: (event) => paid.push(event.reference),
        });
        const result = await maybeReconcilePayments({
          host,
          service: service(client, clock),
          clock,
          scanTimeoutMs: 200,
          onError: silent,
        });
        assert.equal(result.reason, "ran");
        assert.ok(answered <= scenario.pages_before_deadline + 1);
        now += 12;
      }
      assert.deepEqual(paid, ["order-0"]);
      db.close();
    });

test(spec.vectors[9].name, async () => {
  const scenario = spec.vectors[9];
  const db = memoryPaymentsDb();
  let now = scenario.wallet_created_at + 1000;
  const clock = () => now;
  const repository = createSqlPayments(db, { clock });
  await repository.commitAttempt(snapshot(1, scenario.host_created_at, "host"));
  const walletTimed = snapshot(2, scenario.wallet_created_at);
  walletTimed.checkout.expiresAt = scenario.wallet_expires_at;
  await repository.commitAttempt(walletTimed);
  const client = wallet([
    {
      payment_hash: hash(2),
      created_at: scenario.wallet_created_at,
      settled_at: scenario.wallet_created_at + 1,
    },
  ]);
  const paid = [];
  for (let pass = 0; pass < scenario.max_passes; pass++) {
    const host = createHost({
      db,
      clock,
      amountFor: () => ({ sats: 1 }),
      onPaid: (event) => paid.push(event.reference),
    });
    await maybeReconcilePayments({
      host,
      service: service(client, clock),
      clock,
      overlapSeconds: scenario.overlap,
      onError: silent,
    });
    if (pass === 0) {
      assert.deepEqual(
        [client.calls[0].from, client.calls[0].until],
        [
          scenario.wallet_created_at - scenario.overlap,
          scenario.wallet_expires_at + scenario.grace,
        ],
      );
      assert.deepEqual(paid, ["order-2"]);
    }
    now += 12;
  }
  assert.ok(
    client.calls.some((call) => call.from === 0 && call.until === undefined),
    "the host-clock attempt still walks full history",
  );
  assert.deepEqual(paid, ["order-2"]);
  db.close();
});

{
  const scenario = spec.vectors.find((vector) => vector.mixed_clock_sources);
  test(scenario.name, async () => {
    const db = memoryPaymentsDb();
    let now = scenario.created_at_start + scenario.pending_count + 1000;
    const clock = () => now;
    const repository = createSqlPayments(db, { clock });
    const rows = [];
    for (let n = 0; n < scenario.pending_count; n++) {
      const createdAt = scenario.created_at_start + n;
      const source = n % 2 === 0 ? "wallet" : "host";
      const attempt = snapshot(n, createdAt, source);
      attempt.checkout.expiresAt = createdAt + 100_000;
      await repository.commitAttempt(attempt);
      rows.push({
        payment_hash: hash(n),
        created_at: createdAt,
        ...(n === scenario.paid_index ? { settled_at: scenario.settled_at } : {}),
      });
    }
    let calls = 0;
    const client = {
      async listTransactions(request) {
        calls++;
        const visible = rows.filter(
          (row) =>
            (request.unpaid === true || row.settled_at !== undefined) &&
            row.created_at >= request.from &&
            (request.until === undefined || row.created_at <= request.until),
        );
        return {
          transactions: visible.slice(request.offset, request.offset + scenario.page_size),
        };
      },
    };
    const paid = [];
    for (let pass = 0; pass < scenario.max_passes; pass++) {
      // Reconstructed every pass: only the database carries selection progress.
      const host = createHost({
        db,
        clock,
        amountFor: () => ({ sats: 1 }),
        onPaid: (event) => paid.push(event.reference),
      });
      const before = calls;
      await maybeReconcilePayments({
        host,
        service: service(client, clock),
        clock,
        onError: silent,
      });
      assert.ok(calls - before <= spec.max_pages);
      const progress = db
        .prepare("SELECT value FROM openreceive_meta WHERE key = 'transaction_scan_gate'")
        .get().value;
      assert.ok(Buffer.byteLength(progress) <= spec.max_checkpoint_bytes);
      assert.ok(JSON.parse(progress).scheduler.windows.length <= spec.max_windows);
      now += scenario.pass_seconds;
    }
    assert.deepEqual(paid, [`order-${scenario.paid_index}`]);
    const statuses = db
      .prepare("SELECT status, COUNT(*) AS n FROM openreceive_payments GROUP BY status")
      .all()
      .map((row) => [row.status, row.n]);
    assert.deepEqual(Object.fromEntries(statuses), {
      pending: scenario.pending_count - 1,
      settled: 1,
    });
    db.close();
  });
}

{
  const scenario = spec.vectors.find((vector) => vector.seen_pending);
  test(scenario.name, async () => {
    const db = memoryPaymentsDb();
    let now = scenario.first_scan_at;
    const clock = () => now;
    const host = createHost({
      db,
      clock,
      amountFor: () => ({ sats: 1 }),
      onPaid: () => assert.fail("no payment"),
    });
    const attempt = snapshot(1, scenario.created_at);
    attempt.checkout.expiresAt = scenario.expires_at;
    await host.payments.commitAttempt(attempt);
    const row = {
      payment_hash: hash(1),
      created_at: scenario.created_at,
      transaction_state: "pending",
    };
    const calls = [];
    const client = {
      async listTransactions(request) {
        calls.push(request);
        const visible = request.unpaid === true ? [row] : [];
        return { transactions: visible.slice(request.offset, request.offset + 20) };
      },
    };
    for (const [at, status] of [
      [scenario.first_scan_at, "pending"],
      [scenario.last_scan_at, scenario.status_after_grace],
    ]) {
      now = at;
      calls.length = 0;
      await maybeReconcilePayments({ host, service: service(client, clock), clock });
      // The settled view, then the unpaid page, and no page after it.
      assert.equal(calls.length, scenario.calls_per_pass);
      assert.deepEqual(
        calls.map((call) => call.unpaid === true),
        [false, true],
      );
      assert.equal((await host.payments.findByPaymentHash(hash(1))).status, status);
    }
    db.close();
  });
}

{
  // Issue #210: Alby Hub applies from/until to the time a row last changed, so
  // it lists a paid invoice at the time it was paid.
  const scenario = spec.vectors.find((vector) => vector.listed_by);
  for (const paidAt of [...scenario.paid_at, null])
    test(`${scenario.name}: ${paidAt ?? "unpaid"}`, async () => {
      const db = memoryPaymentsDb();
      const clock = () => scenario.scan_at;
      const fulfilled = [];
      const host = createHost({
        db,
        clock,
        amountFor: () => ({ sats: 1 }),
        onPaid: (event) => fulfilled.push(event.reference),
      });
      const attempt = snapshot(210, scenario.created_at);
      attempt.checkout.expiresAt = scenario.expires_at;
      await host.payments.commitAttempt(attempt);
      const row =
        paidAt === null
          ? undefined
          : { payment_hash: hash(210), created_at: scenario.created_at, settled_at: paidAt };
      const calls = [];
      const client = {
        async listTransactions(request) {
          calls.push(request);
          const listedAt = row?.settled_at;
          const inside =
            listedAt !== undefined &&
            request.from <= listedAt &&
            listedAt <= (request.until ?? Number.MAX_SAFE_INTEGER);
          return {
            transactions: (inside ? [row] : []).slice(request.offset, request.offset + 20),
          };
        },
      };
      const result = await maybeReconcilePayments({
        host,
        service: service(client, clock),
        clock,
        overlapSeconds: scenario.overlap,
      });
      assert.equal(result.reason, "ran");
      assert.deepEqual(
        [calls[0].from, calls[0].until],
        [scenario.created_at - scenario.overlap, scenario.expires_at + scenario.grace],
      );
      const stored = await host.payments.findByPaymentHash(hash(210));
      if (paidAt === null)
        assert.deepEqual(
          [stored.status, stored.statusReason, fulfilled],
          ["expired", "not_found_after_expiry", []],
        );
      else
        assert.deepEqual(
          [stored.status, stored.paidAt, fulfilled],
          ["settled", paidAt, ["order-210"]],
        );
      db.close();
    });
}

test("a window saved with the old end is scanned to the end its attempts give", async () => {
  // The gate checkpoint of 0.6.9 can hold a window it queued but had not
  // started. It ends 60 seconds after creation and may still prove absence.
  const scenario = spec.vectors.find((vector) => vector.listed_by);
  const db = memoryPaymentsDb();
  let now = scenario.scan_at;
  const clock = () => now;
  const fulfilled = [];
  const host = createHost({
    db,
    clock,
    amountFor: () => ({ sats: 1 }),
    onPaid: (event) => fulfilled.push(event.reference),
  });
  const attempt = snapshot(210, scenario.created_at);
  attempt.checkout.expiresAt = scenario.expires_at;
  await host.payments.commitAttempt(attempt);
  const claim = await host.payments.claimReconcileGate({ now, intervalSeconds: 3 });
  assert.equal(
    await host.payments.checkpointReconcileGate({
      claim,
      scheduler: {
        cursor: null,
        windows: [
          {
            attempts: [
              {
                payment_hash: hash(210),
                created_at: scenario.created_at,
                expires_at: scenario.expires_at,
                created_at_source: "wallet",
              },
            ],
            from: scenario.created_at - scenario.overlap,
            until: scenario.created_at + scenario.overlap,
            view: "default",
            offset: 0,
            started_at: now,
            absence_safe: true,
            observations: {},
          },
        ],
      },
      now,
      release: true,
    }),
    true,
  );
  // Paid 75 seconds after it was made; the wallet lists it by that time.
  const row = {
    payment_hash: hash(210),
    created_at: scenario.created_at,
    settled_at: scenario.created_at + 75,
  };
  const calls = [];
  const client = {
    async listTransactions(request) {
      calls.push(request);
      const inside =
        request.from <= row.settled_at &&
        row.settled_at <= (request.until ?? Number.MAX_SAFE_INTEGER);
      return { transactions: (inside ? [row] : []).slice(request.offset, request.offset + 20) };
    },
  };
  now += 60;
  const result = await maybeReconcilePayments({
    host,
    service: service(client, clock),
    clock,
    overlapSeconds: scenario.overlap,
  });
  assert.equal(result.reason, "ran");
  assert.equal(calls[0].until, scenario.expires_at + scenario.grace);
  const stored = await host.payments.findByPaymentHash(hash(210));
  assert.deepEqual(
    [stored.status, stored.paidAt, fulfilled],
    ["settled", row.settled_at, ["order-210"]],
  );
  db.close();
});

test("a slice takes its end from the window's attempts, never from the window", async () => {
  const requests = [];
  const client = {
    async listTransactions(request) {
      requests.push(request);
      return { transactions: [] };
    },
  };
  const attempt = {
    payment_hash: hash(1),
    created_at: 5000,
    expires_at: 5600,
    created_at_source: "wallet",
  };
  const scan = async (window) => {
    requests.length = 0;
    const slice = await scanPaymentSlice({ client, window, clock: () => 7000 });
    return [requests[0].until, slice.window.until];
  };
  const built = createPaymentScanWindow([attempt], 7000);
  assert.equal(built.until, 6500);
  // A saved window with the old end, with none, and with one too late.
  assert.deepEqual(await scan({ ...built, until: 5060 }), [6500, 6500]);
  const { until: _until, ...withoutEnd } = built;
  assert.deepEqual(await scan(withoutEnd), [6500, 6500]);
  assert.deepEqual(await scan({ ...built, until: 9_999_999 }), [6500, 6500]);
  // A host-timed attempt, or one without an expiry, leaves the window open-ended.
  const hostTimed = [attempt, { ...attempt, payment_hash: hash(2), created_at_source: "host" }];
  assert.equal("until" in createPaymentScanWindow(hostTimed, 7000), false);
  assert.deepEqual(await scan({ ...createPaymentScanWindow(hostTimed, 7000), until: 5060 }), [
    undefined,
    undefined,
  ]);
  const { expires_at: _expiry, ...withoutExpiry } = attempt;
  assert.equal("until" in createPaymentScanWindow([attempt, withoutExpiry], 7000), false);
  assert.deepEqual(await scan({ ...built, attempts: [attempt, withoutExpiry] }), [
    undefined,
    undefined,
  ]);
  // The latest expiry of a cohort decides.
  const later = { ...attempt, payment_hash: hash(3), created_at: 5200, expires_at: 8800 };
  assert.deepEqual(
    [
      createPaymentScanWindow([attempt, later], 7000).from,
      ...(await scan({ ...built, attempts: [attempt, later] })),
    ],
    [4940, 9700, 9700],
  );
});

// A pass is bounded to 9.5 seconds of real time, but the gate counts whole
// seconds: claimed at 100.9 it reads 100, and ending at 110.3 it reads 110.
// A lease of ten seconds was over by then, so the pass lost its last
// checkpoint: its absence results and its place in a long wallet history.
test("a pass that ends inside its time bound keeps its result when ten clock seconds have ticked", async () => {
  const db = memoryPaymentsDb();
  let now = 1100;
  const clock = () => now;
  const host = createHost({ db, clock, amountFor: () => ({ sats: 1 }), onPaid: () => {} });
  await host.payments.commitAttempt(snapshot(301, 1090));
  const client = {
    async listTransactions() {
      now = 1110;
      return { transactions: [] };
    },
  };
  const errors = [];
  const result = await maybeReconcilePayments({
    host,
    service: service(client, clock),
    clock,
    onError: (error) => errors.push(error),
  });
  assert.deepEqual(errors, []);
  assert.equal(result.reason, "ran");
  assert.deepEqual(
    result.checks.map((check) => check.paymentHash),
    [hash(301)],
  );
  db.close();
});

test("a pass that died holds the gate for its lease and no longer", async () => {
  const db = memoryPaymentsDb();
  const now = 1100;
  const clock = () => now;
  const host = createHost({ db, clock, amountFor: () => ({ sats: 1 }), onPaid: () => {} });
  await host.payments.commitAttempt(snapshot(302, 1090));
  const result = await maybeReconcilePayments({
    host,
    service: {
      scanPaymentSlice: async () => {
        throw new Error("relay closed");
      },
    },
    clock,
    onError: silent,
  });
  assert.equal(result.reason, "scan_failed");
  assert.equal(await host.payments.claimReconcileGate({ now: now + 11, intervalSeconds: 3 }), null);
  assert.notEqual(
    await host.payments.claimReconcileGate({ now: now + 12, intervalSeconds: 3 }),
    null,
  );
  db.close();
});
