import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fulfillmentNote, supabasePaymentsMigrationSql } from "../packages/js/core/src/index.ts";
import { paymentsSchemaSql } from "../packages/js/http/src/sql-payments.ts";
import {
  finalizeScaffoldOptions,
  parseScaffoldPaymentsArgv,
  renderScaffoldPaymentsFiles,
  runCli,
  runScaffoldPayments,
} from "../packages/js/node/src/cli.ts";
import { canonicalPaymentsDdlStatements } from "../packages/js/node/src/scaffold/shared.ts";
import { OPENRECEIVE_DIALECTS, OPENRECEIVE_ORMS } from "../packages/js/node/src/scaffold/types.ts";

const SCHEMA_PATHS = {
  prisma: "prisma/schema.openreceive.prisma",
  drizzle: "src/db/openreceive-tables.ts",
  typeorm: "src/migrations/20260101000000-create-openreceive-tables.ts",
  sequelize: "migrations/20260101000000-create-openreceive-tables.cjs",
  knex: "db/migrations/20260101000000_create_openreceive_tables.mjs",
};

const CANONICAL_COLUMNS = [
  /reference|reference/,
  /payment_hash|paymentHash/,
  /\bstatus\b/,
  /status_reason|statusReason/,
  /paid_at|paidAt/,
  /expires_at|expiresAt/,
  /created_at|createdAt/,
  /updated_at|updatedAt/,
  /checkout_data|checkoutData/,
  /swap_data|swapData/,
  /client_ip|clientIp/,
];

function renderFor(orm, dialect, extra = {}) {
  return renderScaffoldPaymentsFiles(
    finalizeScaffoldOptions({
      orm,
      dialect,
      force: false,
      outDir: ".",
      ...extra,
    }),
  );
}

/**
 * The generated files carry the fulfillment note, which deliberately SHOWS
 * host-side locking SQL. Those lines are guidance in a comment, not emitted
 * logic, so assertions about what the scaffold emits must exclude them.
 * Matching against the note's own lines keeps this exact: new note text is
 * excluded automatically, anything else is not.
 */
function withoutFulfillmentNote(text, tableName = "openreceive_payments") {
  const noteLines = new Set(
    fulfillmentNote("", tableName)
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== ""),
  );
  return text
    .split("\n")
    .filter((line) => !noteLines.has(line.replace(/^\s*(\/\/|\*|#)\s?/, "").trim()))
    .join("\n");
}

function schemaFile(files, orm) {
  const file = files.find((candidate) => candidate.path === SCHEMA_PATHS[orm]);
  assert.ok(file, `missing schema/migration file for ${orm}`);
  return file;
}

function guideFile(files) {
  const file = files.find((candidate) => candidate.path === "OPENRECEIVE_PAYMENTS.md");
  assert.ok(file, "missing OPENRECEIVE_PAYMENTS.md");
  return file;
}

test("scaffold payments help is advertised from the root CLI", async () => {
  const lines = [];
  const code = await runCli({
    argv: ["help"],
    cwd: process.cwd(),
    stdout: { write: (message) => lines.push(message) },
    stderr: { write: () => {} },
    isTTY: false,
  });
  assert.equal(code, 0);
  assert.match(lines.join(""), /scaffold payments/);
});

test("scaffold payments help documents flags and the schema-plus-guide contract", async () => {
  const lines = [];
  const code = await runCli({
    argv: ["scaffold", "payments", "--help"],
    cwd: process.cwd(),
    stdout: { write: (message) => lines.push(message) },
    stderr: { write: () => {} },
    isTTY: false,
  });
  assert.equal(code, 0);
  const text = lines.join("");
  assert.match(text, /--dialect/);
  assert.match(text, /postgres \| sqlite/);
  assert.match(text, /schema\/migration/);
  assert.match(text, /wiring guide/);
  assert.match(text, /OpenReceive owns the\s+payment-attempt repository/);
});

test("scaffold payments requires --orm when not interactive", async () => {
  const errors = [];
  const code = await runCli({
    argv: ["scaffold", "payments"],
    cwd: process.cwd(),
    stdout: { write: () => {} },
    stderr: { write: (message) => errors.push(message) },
    isTTY: false,
  });
  assert.equal(code, 1);
  assert.match(errors.join(""), /Missing --orm|--orm/);
});

test("parseScaffoldPaymentsArgv accepts ORM, dialect, and table flags", () => {
  for (const orm of OPENRECEIVE_ORMS) {
    for (const dialect of OPENRECEIVE_DIALECTS) {
      const parsed = parseScaffoldPaymentsArgv([
        "--orm",
        orm,
        "--dialect",
        dialect,
        "--table-name",
        "shop_payment_attempts",
        "--meta-table-name",
        "shop_payment_meta",
        "--force",
        "--out-dir",
        "./backend",
      ]);
      assert.equal(parsed.partial.orm, orm);
      assert.equal(parsed.partial.dialect, dialect);
      assert.equal(parsed.partial.tableName, "shop_payment_attempts");
      assert.equal(parsed.partial.metaTableName, "shop_payment_meta");
      assert.equal(parsed.partial.force, true);
      assert.equal(parsed.partial.outDir, "./backend");
    }
  }
});

test("unknown options are rejected", () => {
  assert.throws(
    () => parseScaffoldPaymentsArgv(["--orm", "knex", "--order-model", "Purchase"]),
    /Unexpected option: --order-model/,
  );
});

test("each ORM emits its schema/migration files plus the wiring guide", () => {
  // Prisma's schema language cannot express the CHECK constraints or the seed
  // row, so it alone carries a raw-SQL companion file.
  const extraPaths = { prisma: ["prisma/openreceive-constraints.sql"] };
  for (const orm of OPENRECEIVE_ORMS) {
    for (const dialect of OPENRECEIVE_DIALECTS) {
      const files = renderFor(orm, dialect);
      assert.deepEqual(
        files.map((file) => file.path).sort(),
        [SCHEMA_PATHS[orm], ...(extraPaths[orm] ?? []), "OPENRECEIVE_PAYMENTS.md"].sort(),
        `${orm}/${dialect} emitted an unexpected file set`,
      );
    }
  }
});

test("schema files carry every canonical column with unix-integer timestamps", () => {
  for (const orm of OPENRECEIVE_ORMS) {
    for (const dialect of OPENRECEIVE_DIALECTS) {
      const schema = schemaFile(renderFor(orm, dialect), orm).contents;
      assert.match(schema, /openreceive_payments/);
      for (const column of CANONICAL_COLUMNS) {
        assert.match(schema, column, `${orm}/${dialect} schema missing ${column}`);
      }
      assert.match(schema, /pending/, `${orm}/${dialect} schema missing status default`);
      assert.match(
        schema,
        /status.{0,40}created/is,
        `${orm}/${dialect} schema missing (status, created_at) index`,
      );
      // The rate limiter counts on (client_ip, inserted_at) — an immutable
      // local-clock stamp. A template that drops the column or index silently
      // breaks DB-backed rate limiting.
      assert.match(
        schema,
        /client_?[iI]p.{0,40}inserted/is,
        `${orm}/${dialect} schema missing (client_ip, inserted_at) index`,
      );
      // Timestamps are unix-seconds integers, never Date/datetime columns.
      assert.doesNotMatch(
        schema,
        /DateTime|DataTypes\.DATE\b|mode:\s*"timestamp"|table\.timestamp\(|timestamptz|\bdatetime\b|useTz|@updatedAt/i,
        `${orm}/${dialect} schema must not use datetime columns`,
      );
    }
  }
});

test("scaffold DDL matches the repository's canonical schema, per dialect", () => {
  // The scaffold and @openreceive/http both render the shared canonical DDL
  // from @openreceive/core; this pins the two entry points to each other.
  const normalize = (sql) =>
    sql
      .replaceAll(";", "\n")
      .split("\n")
      .map((line) => line.trim().replace(/,$/, ""))
      .filter((line) => line !== "")
      .join("\n");
  for (const dialect of OPENRECEIVE_DIALECTS) {
    const scaffold = canonicalPaymentsDdlStatements({
      orm: "typeorm",
      dialect,
      tableName: "openreceive_payments",
      metaTableName: "openreceive_meta",
      outDir: ".",
      force: false,
    }).join("\n");
    assert.equal(
      normalize(scaffold),
      normalize(paymentsSchemaSql(dialect)),
      `${dialect} scaffold DDL drifted from paymentsSchemaSql`,
    );
  }
});

test("raw-DDL migrations embed every canonical statement verbatim", () => {
  for (const orm of ["typeorm", "sequelize", "knex"]) {
    for (const dialect of OPENRECEIVE_DIALECTS) {
      const options = finalizeScaffoldOptions({
        orm,
        dialect,
        force: false,
        outDir: ".",
      });
      const schema = schemaFile(renderScaffoldPaymentsFiles(options), orm).contents;
      for (const statement of canonicalPaymentsDdlStatements(options)) {
        // Inside a template literal, MySQL's backtick-quoted `key` is escaped.
        assert.ok(
          schema.includes(`\`${statement.replaceAll("`", "\\`")}\``),
          `${orm}/${dialect} migration missing canonical statement: ${statement.split("\n")[0]}`,
        );
      }
    }
  }
});

test("every ORM emits both CHECK constraints and the schema_version seed row", () => {
  for (const orm of OPENRECEIVE_ORMS) {
    for (const dialect of OPENRECEIVE_DIALECTS) {
      const files = renderFor(orm, dialect);
      const emitted = files
        .filter((file) => file.path !== "OPENRECEIVE_PAYMENTS.md")
        .map((file) => file.contents)
        .join("\n");
      const guide = guideFile(files).contents;
      assert.match(
        emitted,
        /status IN \('pending', 'settled', 'expired', 'failed', 'attention'\)/,
        `${orm}/${dialect} missing the status CHECK`,
      );
      const hashCheck = {
        postgres: /payment_hash ~ '\^\[0-9a-f\]\{64\}\$'/,
        sqlite: /length\(payment_hash\) = 64 AND payment_hash NOT GLOB '\*\[\^0-9a-f\]\*'/,
        mysql: /payment_hash REGEXP '\(\?-i\)\^\[0-9a-f\]\{64\}\$'/,
      }[dialect];
      assert.match(emitted, hashCheck, `${orm}/${dialect} missing the payment_hash CHECK`);
      // The seed row is what lets the repository's newer-schema refusal probe
      // engage. Drizzle's schema DSL cannot express it, so its wiring guide
      // carries it as a custom migration instead.
      const seed = {
        postgres:
          /INSERT INTO \w+ \(key, value, rev\) VALUES \('schema_version', '1', 0\) ON CONFLICT \(key\) DO NOTHING/,
        sqlite: /INSERT OR IGNORE INTO \w+ \(key, value, rev\) VALUES \('schema_version', '1', 0\)/,
        mysql:
          /INSERT IGNORE INTO \w+ \(\\?`key\\?`, value, rev\) VALUES \('schema_version', '1', 0\)/,
      }[dialect];
      assert.match(
        orm === "drizzle" ? guide : emitted,
        seed,
        `${orm}/${dialect} missing the schema_version seed row`,
      );
    }
  }
});

test("custom table names thread through every emitter", () => {
  for (const orm of OPENRECEIVE_ORMS) {
    const files = renderFor(orm, "postgres", {
      tableName: "shop_payment_attempts",
      metaTableName: "shop_payment_meta",
    });
    const schema = schemaFile(files, orm).contents;
    assert.match(schema, /shop_payment_attempts/, `${orm} schema ignores --table-name`);
    assert.match(schema, /shop_payment_meta/, `${orm} schema ignores --meta-table-name`);
    assert.doesNotMatch(
      withoutFulfillmentNote(schema, "shop_payment_attempts"),
      /\bopenreceive_payments\b|\bopenreceive_meta\b/,
      `${orm} schema still references the default table names`,
    );
    assert.match(guideFile(files).contents, /shop_payment_attempts/);
  }
});

test("no repository, settlement, or locking logic is emitted", () => {
  for (const orm of OPENRECEIVE_ORMS) {
    for (const dialect of OPENRECEIVE_DIALECTS) {
      const files = renderFor(orm, dialect);
      const joined = withoutFulfillmentNote(
        files.map((file) => `${file.path}\n${file.contents}`).join("\n"),
      );
      assert.doesNotMatch(
        joined,
        /commitAttempt|markPaidOnce|markOpenReceivePaidOnce|listUnsettledAttempts|listReconcilableAttempts|HostRepository|payments-repository|host\.stub|AttemptConflict|onFirstSettlement|liveAttemptCommitDecision|paymentInsert/,
        `${orm}/${dialect} must not emit repository/settlement logic`,
      );
      assert.doesNotMatch(
        joined,
        /FOR UPDATE|for update|pessimistic_write|\.forUpdate\(/,
        `${orm}/${dialect} must not emit locking code`,
      );
    }
  }
});

test("wiring guide shows the library host wiring and the optional worker", () => {
  for (const orm of OPENRECEIVE_ORMS) {
    for (const dialect of OPENRECEIVE_DIALECTS) {
      const guide = guideFile(renderFor(orm, dialect)).contents;
      assert.match(guide, /import \{ createHost \} from "@openreceive\/http";/);
      assert.match(guide, /createHost\(\{ db, amountFor, onPaid \}\)/);
      // Default settlement is opportunistic (no boot-time loop); the worker is
      // an optional separate process wired by a host script.
      assert.match(guide, /opportunisticReconcile/);
      assert.match(guide, /startNotificationWorker\(\{ service, host \}\)/);
      assert.doesNotMatch(guide, /startReconciler/);
      assert.match(guide, /unix-seconds integers/);
      assert.match(guide, /status_reason/);
      assert.match(guide, /openreceive_meta/);
      // onPaid writes through the settlement transaction's `query`, as the
      // agent directions and the ORM guide say: never the ORM's own connection.
      assert.match(
        guide,
        /const onPaid = async \(\{ reference, paidAt, query \}\) => \{\n {2}await query\(/,
      );
      assert.doesNotMatch(guide, /Plain ORM calls|with\s+your own ORM/);
      // The documented outbox rule: onPaid records the delivery work inside
      // the settlement transaction and never reaches outside it, because a
      // rollback retries onPaid and an inline shipment would run twice.
      assert.doesNotMatch(guide, /shipOrder|await ship|sendEmail/);
      const placeholders = dialect === "postgres" ? /\(\$1, \$2\)/ : /\(\?, \?\)/;
      assert.match(guide, /await query\("INSERT INTO outbox \(kind, reference\) VALUES /);
      assert.match(guide.match(/INSERT INTO outbox[^\n]*/)[0], placeholders);
      assert.match(guide, /after commit/);
    }
  }
});

test("wiring guide gives per-ORM db guidance and adapter snippets", () => {
  // The three ORMs that need an adapter get the SHIPPED factory, never a
  // hand-rolled copy of it. The hand-rolled Prisma recipe routed every
  // statement through $queryRawUnsafe — exactly the bug prismaDb's statement
  // router exists to avoid — so a host that copied it got a subtly broken
  // settlement path.
  const prismaPg = guideFile(renderFor("prisma", "postgres")).contents;
  assert.match(prismaPg, /import \{ prismaDb \} from "@openreceive\/http"/);
  assert.match(prismaPg, /prismaDb\(prisma, "postgres"\)/);
  assert.match(prismaPg, /verbatim/);
  assert.match(prismaPg, /plain objects/);
  // No recipe may build its own adapter, and none may renumber placeholders:
  // the library renders statements per dialect and host SQL reaches the driver
  // as written.
  assert.doesNotMatch(prismaPg, /SqlAdapter = \{/);
  assert.doesNotMatch(prismaPg, /numbered\(/);

  const prismaSqlite = guideFile(renderFor("prisma", "sqlite")).contents;
  assert.match(prismaSqlite, /prismaDb\(prisma, "sqlite"\)/);
  assert.doesNotMatch(prismaSqlite, /numbered\(/);

  const knexGuide = guideFile(renderFor("knex", "postgres")).contents;
  assert.match(knexGuide, /knexDb\(knex, "postgres"\)/);
  assert.match(knexGuide, /verbatim/);
  assert.doesNotMatch(knexGuide, /SqlAdapter = \{/);

  const typeormGuide = guideFile(renderFor("typeorm", "postgres")).contents;
  assert.match(typeormGuide, /typeOrmDb\(dataSource, "postgres"\)/);
  assert.doesNotMatch(typeormGuide, /SqlAdapter = \{/);

  const drizzlePg = guideFile(renderFor("drizzle", "postgres")).contents;
  assert.match(drizzlePg, /underlying driver handle/);
  assert.match(drizzlePg, /db: pool/);

  const drizzleSqlite = guideFile(renderFor("drizzle", "sqlite")).contents;
  assert.match(drizzleSqlite, /db: sqlite/);

  // Sequelize is first-class now: the shipped sequelizeDb, not a second pool
  // opened against the same database.
  const sequelizePg = guideFile(renderFor("sequelize", "postgres")).contents;
  assert.match(sequelizePg, /sequelizeDb\(sequelize, "postgres"\)/);
  assert.doesNotMatch(sequelizePg, /new Pool\(/);

  const sequelizeSqlite = guideFile(renderFor("sequelize", "sqlite")).contents;
  assert.match(sequelizeSqlite, /sequelizeDb\(sequelize, "sqlite"\)/);
});

test("sqlite schemas use sqlite constructs", () => {
  const drizzle = schemaFile(renderFor("drizzle", "sqlite"), "drizzle").contents;
  assert.match(drizzle, /drizzle-orm\/sqlite-core/);
  assert.doesNotMatch(drizzle, /drizzle-orm\/pg-core|jsonb\(/);

  const typeorm = schemaFile(renderFor("typeorm", "sqlite"), "typeorm").contents;
  assert.match(typeorm, /INTEGER PRIMARY KEY AUTOINCREMENT/);
  assert.doesNotMatch(typeorm, /GENERATED ALWAYS AS IDENTITY/);

  const typeormPg = schemaFile(renderFor("typeorm", "postgres"), "typeorm").contents;
  assert.match(typeormPg, /GENERATED ALWAYS AS IDENTITY/);
  assert.match(typeormPg, /paid_at BIGINT/);

  const prisma = schemaFile(renderFor("prisma", "sqlite"), "prisma").contents;
  assert.match(prisma, /Int\s+@id @default\(autoincrement\(\)\)/);
});

test("mysql schemas use MySQL types and the guide claims the order through ROW_COUNT()", () => {
  const drizzle = schemaFile(renderFor("drizzle", "mysql"), "drizzle").contents;
  assert.match(drizzle, /from "drizzle-orm\/mysql-core"/);
  assert.match(drizzle, /checkoutData: mediumtext\("checkout_data"\)\.notNull\(\)/);
  assert.match(drizzle, /key: varchar\("key", \{ length: 191 \}\)\.primaryKey\(\)/);

  const prismaFiles = renderFor("prisma", "mysql");
  const prisma = schemaFile(prismaFiles, "prisma").contents;
  // Prisma's default String is VARCHAR(191): too short for these columns.
  assert.match(prisma, /checkoutData String {2}@map\("checkout_data"\) @db\.MediumText/);
  assert.match(prisma, /reference {6}String {2}@map\("reference"\) @db\.VarChar\(255\)/);
  const constraints = prismaFiles.find(
    (file) => file.path === "prisma/openreceive-constraints.sql",
  ).contents;
  assert.match(
    constraints,
    /ALTER TABLE `openreceive_payments` ADD CONSTRAINT `openreceive_payments_hash_check` CHECK/,
  );

  const typeorm = schemaFile(renderFor("typeorm", "mysql"), "typeorm").contents;
  assert.match(typeorm, /AUTO_INCREMENT PRIMARY KEY/);
  assert.match(typeorm, /\\`key\\` VARCHAR\(191\)/);

  for (const orm of OPENRECEIVE_ORMS) {
    const guide = guideFile(renderFor(orm, "mysql")).contents;
    assert.match(guide, /SET state = 'paid', paid_at = \?\n {6}WHERE id = \?/);
    assert.match(guide, /SELECT ROW_COUNT\(\) AS claimed/);
    assert.doesNotMatch(guide, /RETURNING id|= \$1/);
  }
  assert.match(guideFile(renderFor("drizzle", "mysql")).contents, /drizzle-orm\/mysql2/);
  assert.match(guideFile(renderFor("prisma", "mysql")).contents, /prismaDb\(prisma, "mysql"\)/);
});

// reference is text and nothing relates it to another table.
test("no ORM emits a relation for reference", () => {
  for (const orm of OPENRECEIVE_ORMS) {
    for (const dialect of OPENRECEIVE_DIALECTS) {
      const schema = schemaFile(renderFor(orm, dialect), orm).contents;
      assert.doesNotMatch(
        schema,
        /@relation|\.references\(|REFERENCES/,
        `${orm}/${dialect} should not emit a relation for reference`,
      );
      assert.match(
        schema,
        /reference (?:TEXT|VARCHAR\(255\)) NOT NULL|reference\s+String\s+@map\("reference"\)|reference: (?:text\("reference"\)|varchar\("reference", \{ length: 255 \}\))/,
        `${orm}/${dialect} should type reference as text`,
      );
    }
  }
});

// Every generated file carries the note, and the note carries the two things a
// host must actually do: guard the transition, and know where the guarantee
// stops.
test("every generated schema and the guide carry the fulfillment note", () => {
  for (const orm of OPENRECEIVE_ORMS) {
    const files = renderFor(orm, "postgres");
    for (const contents of [schemaFile(files, orm).contents, guideFile(files).contents]) {
      assert.match(contents, /WHAT OPENRECEIVE GUARANTEES|What openreceive guarantees/);
      assert.match(contents, /WHAT YOU MUST GUARANTEE|What you must guarantee/);
      assert.match(contents, /AND state = 'awaiting_payment'/);
      assert.match(contents, /FOR UPDATE/);
      assert.doesNotMatch(contents, /FOREIGN KEY|ON DELETE/);
    }
  }
});

test("scaffold logs plan details including dialect", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "openreceive-scaffold-"));
  try {
    const output = [];
    const code = await runCli({
      argv: ["scaffold", "payments", "--orm", "knex", "--dialect", "sqlite"],
      cwd: dir,
      stdout: { write: (message) => output.push(message) },
      stderr: { write: () => {} },
      isTTY: false,
    });
    assert.equal(code, 0);
    const text = output.join("");
    assert.match(text, /orm:\s+knex/);
    assert.match(text, /dialect:\s+sqlite/);
    assert.match(text, /Writing files/);
    assert.match(text, /wrote /);
    assert.match(text, /Done\./);
    assert.match(text, /single-writer/);
    assert.match(text, /createHost\(\{ db, amountFor, onPaid \}\)/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("interactive wizard fills missing options and writes files", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "openreceive-scaffold-"));
  const answers = ["prisma", "sqlite", "."];
  try {
    const output = [];
    const code = await runCli({
      argv: ["scaffold", "payments", "--interactive"],
      cwd: dir,
      stdout: { write: (message) => output.push(message) },
      stderr: { write: () => {} },
      isTTY: true,
      prompt: async () => answers.shift() ?? "",
    });
    assert.equal(code, 0);
    const schema = await readFile(path.join(dir, "prisma/schema.openreceive.prisma"), "utf8");
    assert.match(schema, /model OpenReceivePayment/);
    assert.match(schema, /@@map\("openreceive_payments"\)/);
    assert.match(schema, /Dialect: sqlite/);
    const guide = await readFile(path.join(dir, "OPENRECEIVE_PAYMENTS.md"), "utf8");
    assert.match(guide, /createHost\(\{ db, amountFor, onPaid \}\)/);
    assert.match(output.join(""), /wrote /);
    assert.match(output.join(""), /dialect:\s+sqlite/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("scaffold refuses to overwrite without --force", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "openreceive-scaffold-"));
  try {
    const first = await runCli({
      argv: ["scaffold", "payments", "--orm", "knex"],
      cwd: dir,
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      isTTY: false,
    });
    assert.equal(first, 0);

    const errors = [];
    const second = await runCli({
      argv: ["scaffold", "payments", "--orm", "knex"],
      cwd: dir,
      stdout: { write: () => {} },
      stderr: { write: (message) => errors.push(message) },
      isTTY: false,
    });
    assert.equal(second, 1);
    assert.match(errors.join(""), /--force/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("--supabase writes one Supabase migration and its guide, once", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "openreceive-scaffold-"));
  const run = (argv, now) => {
    const out = [];
    return runScaffoldPayments({
      argv,
      cwd: dir,
      stdout: { write: (message) => out.push(message) },
      stderr: { write: () => {} },
      isTTY: false,
      now: () => now,
    }).then((code) => ({ code, out: out.join("") }));
  };
  try {
    const first = await run(["--supabase"], new Date("2026-10-10T21:04:05.678Z"));
    assert.equal(first.code, 0);
    assert.match(first.out, /wrote supabase\/migrations\/20261010210405_openreceive\.sql/);
    const migration = await readFile(
      path.join(dir, "supabase/migrations/20261010210405_openreceive.sql"),
      "utf8",
    );
    assert.equal(migration, supabasePaymentsMigrationSql());
    for (const required of [
      "enable row level security",
      "from public, anon, authenticated",
      "grant select, insert, update on table public.openreceive_payments, public.openreceive_meta to service_role;",
      "create or replace function public.openreceive_commit_attempt",
      "create or replace function public.openreceive_record_settlement",
      "perform public.openreceive_on_paid(",
      "OPENRECEIVE_ON_PAID_NOT_IMPLEMENTED",
    ])
      assert.ok(migration.includes(required), required);
    const guide = await readFile(path.join(dir, "OPENRECEIVE_PAYMENTS.md"), "utf8");
    assert.match(guide, /storage: \{\n\s+supabase: \{ url: env\.SUPABASE_URL/);
    assert.match(guide, /create or replace function public\.openreceive_on_paid/);
    assert.match(guide, /Fulfilling exactly once/);
    assert.doesNotMatch(guide, /onPaid:/);

    // A second run neither duplicates the migration nor overwrites it silently.
    await assert.rejects(run(["--supabase"], new Date("2026-10-11T00:00:00Z")), /--force/);
    const forced = await run(["--supabase", "--force"], new Date("2026-10-11T00:00:00Z"));
    assert.equal(forced.code, 0);
    assert.deepEqual(await readdir(path.join(dir, "supabase/migrations")), [
      "20261010210405_openreceive.sql",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("--supabase takes no ORM, dialect or table names", () => {
  for (const extra of [
    ["--orm", "knex"],
    ["--dialect", "sqlite"],
    ["--table-name", "payments"],
    ["--meta-table-name", "meta"],
    ["--interactive"],
  ])
    assert.throws(
      () => parseScaffoldPaymentsArgv(["--supabase", ...extra]),
      /--supabase writes Supabase's own migration/,
    );
  assert.equal(parseScaffoldPaymentsArgv(["--supabase", "--out-dir", "app"]).supabase, true);
});
