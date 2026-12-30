import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createSqlPayments, paymentsSchemaSql } from "../packages/js/http/src/index.ts";
import { knexDb, prismaDb, sequelizeDb, typeOrmDb } from "../packages/js/http/src/orm-adapters.ts";

// ---------------------------------------------------------------------------
// knexDb — the per-driver RESULT shape is the whole reason the factory exists:
// knex's sqlite3 driver resolves the rows array itself, pg wraps it in
// `{ rows }`.

function fakeKnex(rawResult) {
  const calls = [];
  const rawOn = (scope) => async (sql, bindings) => {
    calls.push({ scope, sql, bindings });
    return rawResult;
  };
  return {
    calls,
    raw: rawOn("root"),
    client: {
      acquireConnection: async () => ({ query: rawOn("root") }),
      releaseConnection: async () => {},
    },
    transaction: (run) =>
      run({
        raw: rawOn("trx"),
        client: {
          acquireConnection: async () => ({ query: rawOn("trx") }),
          releaseConnection: async () => {},
        },
      }),
  };
}

test("knexDb postgres unwraps the pg driver's { rows }", async () => {
  const knex = fakeKnex({ rows: [{ id: 1 }] });
  const rows = await knexDb(knex, "postgres").query("SELECT 1", [7]);
  assert.deepEqual(rows, [{ id: 1 }]);
  assert.deepEqual(knex.calls, [{ scope: "root", sql: "SELECT 1", bindings: [7] }]);
});

test("knexDb sqlite passes the driver's rows array through", async () => {
  const knex = fakeKnex([{ id: 1 }, { id: 2 }]);
  const rows = await knexDb(knex, "sqlite").query("SELECT 1");
  // `result[0]` here would be the first ROW — the exact break the factory guards.
  assert.deepEqual(rows, [{ id: 1 }, { id: 2 }]);
});

test("knexDb mysql sends SQL verbatim to Knex's callback-API mysql2 connection", async () => {
  const calls = [];
  const connection = {
    query(sql, values, callback) {
      calls.push({ sql, values });
      callback(null, /^select/i.test(sql) ? [{ id: 1 }] : { affectedRows: 1 });
    },
  };
  const knex = {
    raw: async () => {
      throw new Error("raw() would rewrite `??` and `\\?`");
    },
    client: { acquireConnection: async () => connection, releaseConnection: async () => {} },
    transaction: (run) => run(knex),
  };
  const adapter = knexDb(knex, "mysql");
  assert.deepEqual(await adapter.query("SELECT '??' AS x"), [{ id: 1 }]);
  assert.deepEqual(await adapter.query("UPDATE t SET x = ?", [1]), []);
  assert.deepEqual(calls, [
    { sql: "SELECT '??' AS x", values: undefined },
    { sql: "UPDATE t SET x = ?", values: [1] },
  ]);
});

test("knexDb transactions query through the trx executor, not the root", async () => {
  const knex = fakeKnex({ rows: [] });
  await knexDb(knex, "postgres").transaction((tx) => tx.query("UPDATE t SET x = $1", [1]));
  assert.deepEqual(knex.calls, [{ scope: "trx", sql: "UPDATE t SET x = $1", bindings: [1] }]);
});

// ---------------------------------------------------------------------------
// prismaDb — Prisma splits raw SQL across $queryRawUnsafe (rows) and
// $executeRawUnsafe (affected count), so the factory routes by statement.

function fakePrisma() {
  const calls = [];
  const executorOn = (scope) => ({
    $queryRawUnsafe: async (sql, ...params) => {
      calls.push({ scope, kind: "query", sql, params });
      return [{ id: "row" }];
    },
    $executeRawUnsafe: async (sql, ...params) => {
      calls.push({ scope, kind: "execute", sql, params });
      return 1;
    },
  });
  return {
    calls,
    ...executorOn("root"),
    $transaction: (run) => run(executorOn("tx")),
  };
}

test("prismaDb routes SELECT/VALUES/WITH heads through $queryRawUnsafe", async () => {
  const prisma = fakePrisma();
  const adapter = prismaDb(prisma, "postgres");
  assert.deepEqual(await adapter.query("SELECT 1"), [{ id: "row" }]);
  assert.deepEqual(await adapter.query(" with c as (select 1) select * from c"), [{ id: "row" }]);
  assert.deepEqual(
    prisma.calls.map((call) => call.kind),
    ["query", "query"],
  );
});

test("prismaDb routes RETURNING through $queryRawUnsafe — the onPaid claim depends on its rows", async () => {
  const prisma = fakePrisma();
  const claimed = await prismaDb(prisma, "postgres").query(
    "UPDATE orders SET state = 'paid' WHERE id = $1 AND state = 'awaiting_payment' RETURNING id",
    ["order-1"],
  );
  assert.deepEqual(claimed, [{ id: "row" }]);
  assert.deepEqual(prisma.calls, [
    {
      scope: "root",
      kind: "query",
      sql: "UPDATE orders SET state = 'paid' WHERE id = $1 AND state = 'awaiting_payment' RETURNING id",
      params: ["order-1"],
    },
  ]);
});

test("prismaDb runs row-less statements through $executeRawUnsafe and answers []", async () => {
  const prisma = fakePrisma();
  const rows = await prismaDb(prisma, "sqlite").query("UPDATE t SET x = ? WHERE id = ?", [1, 2]);
  assert.deepEqual(rows, []);
  assert.deepEqual(prisma.calls, [
    { scope: "root", kind: "execute", sql: "UPDATE t SET x = ? WHERE id = ?", params: [1, 2] },
  ]);
});

test("prismaDb transactions query through the interactive-transaction client", async () => {
  const prisma = fakePrisma();
  await prismaDb(prisma, "postgres").transaction((tx) => tx.query("SELECT 1"));
  assert.deepEqual(
    prisma.calls.map((call) => call.scope),
    ["tx"],
  );
});

// ---------------------------------------------------------------------------
// typeOrmDb — query passes through verbatim; the transaction must use the
// transaction's own EntityManager or settlement statements land outside it.

function fakeDataSource() {
  const calls = [];
  return {
    calls,
    query: async (sql, params) => {
      calls.push({ scope: "root", sql, params });
      return [{ id: 1 }];
    },
    transaction: (run) =>
      run({
        query: async (sql, params) => {
          calls.push({ scope: "manager", sql, params });
          return undefined; // typeorm resolves nothing for row-less statements
        },
      }),
  };
}

test("typeOrmDb returns rows verbatim and [] for a nullish driver result", async () => {
  const dataSource = fakeDataSource();
  const adapter = typeOrmDb(dataSource, "postgres");
  assert.deepEqual(await adapter.query("SELECT 1", [3]), [{ id: 1 }]);
  assert.deepEqual(await adapter.transaction((tx) => tx.query("UPDATE t SET x = $1", [1])), []);
});

test("typeOrmDb reads MySQL's write result header as no rows", async () => {
  const adapter = typeOrmDb(
    { query: async () => ({ affectedRows: 1, insertId: 0 }), transaction: (run) => run({}) },
    "mysql",
  );
  assert.deepEqual(await adapter.query("UPDATE t SET x = ?", [1]), []);
});

test("typeOrmDb reads the rows out of Postgres's [rows, affected] pair for UPDATE and DELETE", async () => {
  // What TypeORM's Postgres query runner resolves for `UPDATE … RETURNING id`:
  // the guard the scaffold writes, `if (claimed.length === 0) return;`, must
  // see no rows when nothing matched and the row when one did.
  const answers = { none: [[], 0], one: [[{ id: 7 }], 1], plain: [[], 3] };
  const adapter = typeOrmDb(
    { query: async (sql) => answers[sql], transaction: (run) => run({}) },
    "postgres",
  );
  assert.deepEqual(await adapter.query("none"), []);
  assert.deepEqual(await adapter.query("one"), [{ id: 7 }]);
  assert.deepEqual(await adapter.query("plain"), []);
});

test("typeOrmDb transactions query through the manager, never the DataSource", async () => {
  const dataSource = fakeDataSource();
  await typeOrmDb(dataSource, "postgres").transaction((tx) => tx.query("SELECT 1"));
  assert.deepEqual(
    dataSource.calls.map((call) => call.scope),
    ["manager"],
  );
});

// ---------------------------------------------------------------------------
// End-to-end over a real database: a knex-sqlite3-shaped shim on node:sqlite
// proves the factory's contract holds against the real payments schema —
// parameterized writes, reads, and transaction rollback.

function sqliteKnexShim(db) {
  // knex('sqlite3') semantics: raw() resolves the rows array itself, and
  // transaction() wraps the callback in BEGIN/COMMIT with rollback on throw.
  const raw = async (sql, bindings) => {
    const statement = db.prepare(sql);
    if (/^\s*(?:select|values|with)\b/i.test(sql) || /\breturning\b/i.test(sql)) {
      return statement.all(...bindings);
    }
    statement.run(...bindings);
    return [];
  };
  return {
    raw,
    transaction: async (run) => {
      db.exec("BEGIN");
      try {
        const result = await run({ raw });
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

test("knexDb over sqlite runs writes, reads, and rollback against the payments schema", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(paymentsSchemaSql("sqlite"));
  const adapter = knexDb(sqliteKnexShim(db), "sqlite");

  const insert = `INSERT INTO openreceive_meta (key, value, rev) VALUES (?, ?, 0)`;
  assert.deepEqual(await adapter.query(insert, ["k1", "v1"]), []);
  const selected = await adapter.query(`SELECT key, value FROM openreceive_meta WHERE key = ?`, [
    "k1",
  ]);
  // node:sqlite rows are null-prototype objects; spread for the strict compare.
  assert.deepEqual(
    selected.map((row) => ({ ...row })),
    [{ key: "k1", value: "v1" }],
  );

  await assert.rejects(
    adapter.transaction(async (tx) => {
      await tx.query(insert, ["k2", "v2"]);
      throw new Error("abort");
    }),
    /abort/,
  );
  assert.deepEqual(
    await adapter.query(`SELECT key FROM openreceive_meta WHERE key = ?`, ["k2"]),
    [],
  );
});

// Real Knex on better-sqlite3 (checked against knex 3 + better-sqlite3 12)
// resolves a write without RETURNING as the driver's run info, an object, not
// a list. The SqlQuery contract is a list of rows, empty for such a write.
test("knexDb sqlite reads the driver's write result as no rows", async () => {
  const knex = fakeKnex({ changes: 1, lastInsertRowid: 7 });
  const adapter = knexDb(knex, "sqlite");
  assert.deepEqual(await adapter.query("UPDATE t SET x = ?", [1]), []);
  assert.deepEqual(await adapter.transaction((tx) => tx.query("DELETE FROM t")), []);
  assert.deepEqual(await knexDb(fakeKnex(undefined), "sqlite").query("DELETE FROM t"), []);
});

// Real TypeORM on SQLite (checked against typeorm 1.1 + better-sqlite3) has
// one connection. A transaction started while another is open does not wait:
// it becomes a SAVEPOINT inside the open one. The shim models exactly that
// over node:sqlite.
function sqliteTypeOrmShim(db) {
  const log = [];
  let depth = 0;
  const query = async (sql, params = []) => {
    log.push(sql);
    const statement = db.prepare(sql);
    if (/^\s*(?:select|values|with)\b/i.test(sql) || /\breturning\b/i.test(sql)) {
      return statement.all(...params);
    }
    statement.run(...params);
    return undefined;
  };
  const exec = (sql) => {
    log.push(sql);
    db.exec(sql);
  };
  return {
    log,
    query,
    transaction: async (run) => {
      const nested = depth > 0;
      depth += 1;
      exec(nested ? `SAVEPOINT typeorm_${depth - 1}` : "BEGIN TRANSACTION");
      try {
        const result = await run({ query });
        exec(nested ? `RELEASE SAVEPOINT typeorm_${depth - 1}` : "COMMIT");
        return result;
      } catch (error) {
        exec(nested ? `ROLLBACK TO SAVEPOINT typeorm_${depth - 1}` : "ROLLBACK");
        throw error;
      } finally {
        depth -= 1;
      }
    },
  };
}

test("typeOrmDb sqlite runs two payment transactions one after the other, never one inside the other", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(paymentsSchemaSql("sqlite"));
  const dataSource = sqliteTypeOrmShim(db);
  const adapter = typeOrmDb(dataSource, "sqlite");
  const insert = `INSERT INTO openreceive_meta (key, value, rev) VALUES (?, ?, 0)`;
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

  // Two requests at once: the first fails after the second has written. Nested,
  // the second's committed write is undone with the first's rollback.
  const first = adapter.transaction(async (tx) => {
    await tx.query(insert, ["first", "1"]);
    await tick();
    await tick();
    throw new Error("first failed");
  });
  const second = (async () => {
    await tick();
    return adapter.transaction((tx) => tx.query(insert, ["second", "2"]));
  })();
  // A read outside any transaction waits too: it must not see the first's
  // uncommitted row.
  const read = (async () => {
    await tick();
    return adapter.query(`SELECT key FROM openreceive_meta ORDER BY key`);
  })();
  await assert.rejects(first, /first failed/);
  await second;
  assert.deepEqual(
    (await read).map((row) => row.key).filter((key) => key === "first"),
    [],
  );
  assert.deepEqual(
    (
      await adapter.query(
        `SELECT key FROM openreceive_meta WHERE key IN ('first', 'second') ORDER BY key`,
      )
    ).map((row) => row.key),
    ["second"],
  );
  assert.equal(
    dataSource.log.some((sql) => sql.includes("SAVEPOINT")),
    false,
    dataSource.log.join(" | "),
  );
});

test("typeOrmDb on Postgres and MySQL does not queue: the pool gives each transaction its own connection", async () => {
  for (const dialect of ["postgres", "mysql"]) {
    const order = [];
    let release;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    const adapter = typeOrmDb(
      { query: async () => [], transaction: (run) => run({ query: async () => [] }) },
      dialect,
    );
    const slow = adapter.transaction(async () => {
      order.push("slow begins");
      await held;
      order.push("slow ends");
    });
    await adapter.transaction(async () => {
      order.push("fast runs");
    });
    release();
    await slow;
    assert.deepEqual(order, ["slow begins", "fast runs", "slow ends"], dialect);
  }
});

// sequelizeDb — two things differ from every sibling: parameters ride under
// `bind` rather than positionally, and the transaction is carried on the SAME
// instance through an options key instead of a separate executor object. Get
// the second one wrong and settlement statements run outside the transaction.
function sequelizeShim(rows) {
  const calls = [];
  return {
    calls,
    async query(sql, options) {
      calls.push({ sql, options });
      // Sequelize resolves [rows, metadata] for a SELECT, metadata for a write.
      return /^\s*select/i.test(sql) ? [rows, { rowCount: rows.length }] : [undefined, {}];
    },
    async transaction(run) {
      return await run("TX");
    },
  };
}

test("sequelizeDb binds parameters through `bind`, never positionally", async () => {
  const sequelize = sequelizeShim([{ id: 1 }]);
  const rows = await sequelizeDb(sequelize, "postgres").query("SELECT 1 WHERE id = $1", [7]);
  assert.deepEqual(rows, [{ id: 1 }]);
  assert.deepEqual(sequelize.calls[0].options.bind, [7]);
  assert.equal(sequelize.calls[0].options.transaction, undefined);
});

test("sequelizeDb passes MySQL's `?` placeholders as replacements", async () => {
  const sequelize = sequelizeShim([{ id: 1 }]);
  await sequelizeDb(sequelize, "mysql").query("SELECT 1 WHERE id = ?", [7]);
  assert.deepEqual(sequelize.calls[0].options.replacements, [7]);
  assert.equal(sequelize.calls[0].options.bind, undefined);
});

test("sequelizeDb reads rows out of Sequelize's [rows, metadata] pair", async () => {
  const sequelize = sequelizeShim([{ key: "k" }]);
  const adapter = sequelizeDb(sequelize, "sqlite");
  assert.deepEqual(await adapter.query("SELECT key FROM t"), [{ key: "k" }]);
  // A write resolves metadata only: no rows, not a crash.
  assert.deepEqual(await adapter.query("UPDATE t SET x = ?", [1]), []);
});

test("sequelizeDb threads the managed transaction into every statement inside it", async () => {
  const sequelize = sequelizeShim([]);
  await sequelizeDb(sequelize, "postgres").transaction(async (tx) => {
    await tx.query("UPDATE t SET x = $1", [1]);
    await tx.query("SELECT x FROM t");
  });
  assert.equal(sequelize.calls.length, 2);
  for (const call of sequelize.calls) {
    assert.equal(call.options.transaction, "TX", "a statement escaped the transaction");
  }
});

// Real Sequelize 6 semantics on SQLite (checked against sequelize 6 + sqlite3):
// `bind` reads only `$1`-style placeholders, so a `?` statement given `bind`
// fails with SQLITE_RANGE; `replacements` fills each `?` in order. The shim
// models exactly that over node:sqlite, and the payments repository then runs
// its own SQL through it end to end.
function sqliteSequelizeShim(db) {
  return {
    async query(sql, options = {}) {
      if (options.bind !== undefined && /\?/.test(sql)) {
        throw new Error("SQLITE_RANGE: column index out of range");
      }
      const params = options.replacements ?? [];
      const statement = db.prepare(sql);
      if (/^\s*(?:select|values|with)\b/i.test(sql) || /\breturning\b/i.test(sql)) {
        return [statement.all(...params).map((row) => ({ ...row })), {}];
      }
      statement.run(...params);
      return [[], {}];
    },
    async transaction(run) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = await run("TX");
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

test("sequelizeDb over sqlite passes `?` placeholders as replacements and runs the payments repository", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(paymentsSchemaSql("sqlite"));
  const adapter = sequelizeDb(sqliteSequelizeShim(db), "sqlite");
  // The bare statement that used to fail on every parameterized query.
  await adapter.query(`INSERT INTO openreceive_meta (key, value, rev) VALUES (?, ?, 0)`, [
    "k",
    "v",
  ]);
  assert.deepEqual(await adapter.query(`SELECT value FROM openreceive_meta WHERE key = ?`, ["k"]), [
    { value: "v" },
  ]);

  const payments = createSqlPayments(adapter, { clock: () => 1_000 });
  const paymentHash = "a".repeat(64);
  await payments.commitAttempt({
    reference: "order-1",
    paymentHash,
    checkout: {
      reference: "order-1",
      paymentHash,
      bolt11: "lnbc-a",
      amountMsats: 1_000,
      createdAt: 900,
      expiresAt: 1_600,
      fiatQuote: null,
    },
  });
  const attempts = await payments.listForReference("order-1");
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].paymentHash, paymentHash);
  assert.equal(attempts[0].status, "pending");
});
