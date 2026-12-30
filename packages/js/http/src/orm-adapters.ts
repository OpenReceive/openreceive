// Named SqlAdapter factories for ORM handles. `resolveSqlAdapter` recognizes
// pg, mysql2 and SQLite handles structurally, but an ORM's raw-query surface
// is too generic to detect safely — so these are explicit, one per ORM, and
// `dialect` stays a required argument: nothing on the handles states it
// reliably, and every statement arrives already written for it (`$n` on
// postgres, `?` on sqlite and mysql — see SqlQuery). No ORM is imported; the
// parameter types are structural views, like the bindings in sql-adapters.ts.

import { createSerialQueue, type SqlAdapter, type SqlQuery } from "./sql-adapters.ts";

export type SqlDialect = SqlAdapter["dialect"];

/** The raw-query slice of a Knex instance or transaction. */
export interface KnexExecutorLike {
  raw(sql: string, bindings: readonly unknown[]): Promise<unknown>;
  client?: {
    acquireConnection(): Promise<unknown>;
    releaseConnection(connection: unknown): Promise<unknown>;
  };
}

/** Structural view of a Knex instance. */
export interface KnexLike extends KnexExecutorLike {
  transaction<T>(run: (trx: KnexExecutorLike) => Promise<T>): Promise<T>;
}

/**
 * PostgreSQL and MySQL SQL goes directly to the native driver, on the owning
 * executor's connection, so Knex never rewrites a placeholder. A transaction
 * executor returns its own connection and retains it until commit/rollback.
 * SQLite keeps Knex's raw-query path, where a write without RETURNING resolves
 * the driver's run info (an object); that reads as no rows.
 */
export function knexDb(knex: KnexLike, dialect: SqlDialect): SqlAdapter {
  const connectionOwner = (executor: KnexExecutorLike) => {
    const owner = executor.client;
    if (
      typeof owner?.acquireConnection !== "function" ||
      typeof owner.releaseConnection !== "function"
    ) {
      throw new TypeError(
        `${dialect === "mysql" ? "MySQL" : "PostgreSQL"} knexDb requires Knex client.acquireConnection/releaseConnection on both the instance and transaction.`,
      );
    }
    return owner;
  };
  if (dialect !== "sqlite") connectionOwner(knex);
  const queryOn =
    (executor: KnexExecutorLike): SqlQuery =>
    async (sql, params = []) => {
      if (dialect === "sqlite") {
        const result = await executor.raw(sql, [...params]);
        return Array.isArray(result) ? (result as Record<string, unknown>[]) : [];
      }
      const owner = connectionOwner(executor);
      const connection = await owner.acquireConnection();
      try {
        return dialect === "mysql"
          ? await mysqlConnectionQuery(connection, sql, params)
          : await pgConnectionQuery(connection, sql, params);
      } finally {
        await owner.releaseConnection(connection);
      }
    };
  return {
    dialect,
    query: queryOn(knex),
    transaction: (run) => knex.transaction((trx) => run({ query: queryOn(trx) })),
  };
}

async function pgConnectionQuery(
  connection: unknown,
  sql: string,
  params: readonly unknown[],
): Promise<Record<string, unknown>[]> {
  const driver = connection as {
    query?: (sql: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
  };
  if (typeof driver?.query !== "function")
    throw new TypeError("PostgreSQL knexDb requires a native pg connection.");
  return (await driver.query(sql, [...params])).rows ?? [];
}

/** Knex holds callback-API mysql2 (or mysql) connections; a write resolves no rows. */
function mysqlConnectionQuery(
  connection: unknown,
  sql: string,
  params: readonly unknown[],
): Promise<Record<string, unknown>[]> {
  const driver = connection as {
    query?: (
      sql: string,
      values: unknown[] | undefined,
      callback: (error: unknown, result: unknown) => void,
    ) => unknown;
  };
  if (typeof driver?.query !== "function")
    throw new TypeError("MySQL knexDb requires a native mysql2 connection.");
  return new Promise((resolve, reject) => {
    driver.query?.(sql, params.length === 0 ? undefined : [...params], (error, result) => {
      if (error) reject(error);
      else resolve(Array.isArray(result) ? (result as Record<string, unknown>[]) : []);
    });
  });
}

/** The raw-query slice of a PrismaClient or interactive-transaction client. */
export interface PrismaExecutorLike {
  $queryRawUnsafe(sql: string, ...params: unknown[]): Promise<unknown>;
  $executeRawUnsafe(sql: string, ...params: unknown[]): Promise<unknown>;
}

/** Structural view of a PrismaClient. */
export interface PrismaLike extends PrismaExecutorLike {
  $transaction<T>(run: (tx: PrismaExecutorLike) => Promise<T>): Promise<T>;
}

/**
 * Whether a statement produces rows and must run through `$queryRawUnsafe`.
 * Same classification as the built-in SQLite binding: `SELECT`/`VALUES`/`WITH`
 * heads and any `RETURNING` clause. `RETURNING` matters beyond SELECT — the
 * settlement hook's own `UPDATE … RETURNING` claim runs through this query
 * function, and routing it to `$executeRawUnsafe` would drop its rows.
 */
function prismaStatementReturnsRows(sql: string): boolean {
  return /^\s*(?:select|values|with)\b/i.test(sql) || /\breturning\b/i.test(sql);
}

/**
 * Wrap a PrismaClient. Match `dialect` to the Prisma datasource provider.
 * Prisma splits raw SQL across two calls — `$queryRawUnsafe` resolves rows,
 * `$executeRawUnsafe` resolves an affected-row count — so statements are
 * routed by whether they return rows.
 */
export function prismaDb(prisma: PrismaLike, dialect: SqlDialect): SqlAdapter {
  const queryOn =
    (tx: PrismaExecutorLike): SqlQuery =>
    async (sql, params = []) => {
      if (prismaStatementReturnsRows(sql)) {
        return (await tx.$queryRawUnsafe(sql, ...params)) as Record<string, unknown>[];
      }
      await tx.$executeRawUnsafe(sql, ...params);
      return [];
    };
  return {
    dialect,
    query: queryOn(prisma),
    transaction: (run) => prisma.$transaction((tx) => run({ query: queryOn(tx) })),
  };
}

/** The raw-query slice of a TypeORM DataSource or transaction EntityManager. */
export interface TypeOrmExecutorLike {
  query(sql: string, params?: unknown[]): Promise<unknown>;
}

/** Structural view of a TypeORM DataSource. */
export interface TypeOrmLike extends TypeOrmExecutorLike {
  transaction<T>(run: (manager: TypeOrmExecutorLike) => Promise<T>): Promise<T>;
}

/**
 * TypeORM's Postgres drivers answer an UPDATE or DELETE with the pair
 * `[rows, affected]`, not with the rows. A row is an object, never an array,
 * so the pair cannot be mistaken for two rows. Read as rows, a guard such as
 * `if (claimed.length === 0) return;` after `UPDATE … RETURNING id` would see
 * a length of 2 whether or not a row matched.
 */
function typeOrmRows(result: unknown): Record<string, unknown>[] {
  if (!Array.isArray(result)) return [];
  if (result.length === 2 && Array.isArray(result[0]) && typeof result[1] === "number") {
    return result[0] as Record<string, unknown>[];
  }
  return result as Record<string, unknown>[];
}

/**
 * Wrap a TypeORM DataSource. `query` passes the SQL through verbatim and
 * resolves rows for a SELECT and for a statement with RETURNING; on MySQL a
 * write resolves a result header instead, which reads as no rows. The
 * transaction callback must run
 * through the transaction's own EntityManager — falling back to the
 * DataSource would execute settlement statements outside the transaction.
 *
 * On SQLite a DataSource has one connection, and TypeORM does not make a
 * second transaction wait for the first: it turns it into a SAVEPOINT inside
 * the open one, so a rollback of the first undoes the committed work of the
 * second. OpenReceive's own transactions and reads therefore run one at a
 * time here, in arrival order, as on the built-in SQLite adapter. The
 * application's own TypeORM transactions on the same DataSource are not part
 * of that queue.
 */
export function typeOrmDb(dataSource: TypeOrmLike, dialect: SqlDialect): SqlAdapter {
  const queryOn =
    (runner: TypeOrmExecutorLike): SqlQuery =>
    async (sql, params = []) =>
      typeOrmRows(await runner.query(sql, [...params]));
  const query = queryOn(dataSource);
  const transaction: SqlAdapter["transaction"] = (run) =>
    dataSource.transaction((manager) => run({ query: queryOn(manager) }));
  if (dialect !== "sqlite") return { dialect, query, transaction };
  const enqueue = createSerialQueue();
  return {
    dialect,
    query: (sql, params) => enqueue(() => query(sql, params)),
    transaction: (run) => enqueue(() => transaction(run)),
  };
}

/** The raw-query slice of a Sequelize instance or a managed Transaction. */
export interface SequelizeExecutorLike {
  query(
    sql: string,
    options?: {
      readonly bind?: readonly unknown[];
      readonly replacements?: readonly unknown[];
      readonly transaction?: unknown;
    },
  ): Promise<unknown>;
}

/** Structural view of a Sequelize instance. */
export interface SequelizeLike extends SequelizeExecutorLike {
  transaction<T>(run: (transaction: unknown) => Promise<T>): Promise<T>;
}

/**
 * Wrap a Sequelize instance.
 *
 * Sequelize takes bind parameters under `bind` (not positional arguments) and
 * carries the transaction on the SAME instance via an options key rather than
 * a separate executor object — so the transaction callback threads the
 * managed transaction back into every statement. Without that, settlement
 * statements would run outside the transaction on the instance's own pool.
 * On MySQL and SQLite the SQL's `?` placeholders are Sequelize
 * `replacements`, since its `bind` reads only `$1`-style ones (SQLite answers
 * a `?` statement given `bind` with SQLITE_RANGE). Only postgres SQL, which
 * the repository renders with `$1` placeholders, rides under `bind`.
 *
 * `sequelize.query` resolves `[rows, metadata]` for a SELECT and metadata
 * alone for a write, so a non-array result reads as no rows.
 */
export function sequelizeDb(sequelize: SequelizeLike, dialect: SqlDialect): SqlAdapter {
  const queryOn =
    (transaction?: unknown): SqlQuery =>
    async (sql, params = []) => {
      const result = await sequelize.query(sql, {
        ...(dialect === "postgres" ? { bind: [...params] } : { replacements: [...params] }),
        ...(transaction === undefined ? {} : { transaction }),
      });
      const rows = Array.isArray(result) ? result[0] : undefined;
      return Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [];
    };
  return {
    dialect,
    query: queryOn(),
    transaction: (run) =>
      sequelize.transaction((transaction) => run({ query: queryOn(transaction) })),
  };
}
