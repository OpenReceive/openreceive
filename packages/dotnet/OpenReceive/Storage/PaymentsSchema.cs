using System.Text.RegularExpressions;

namespace OpenReceive.Storage;

/// <summary>
/// The engine-owned tables as DDL statements per dialect: <c>openreceive_payments</c> (one row
/// per payment attempt) and <c>openreceive_meta</c> (the durable reconcile gate and the
/// installed schema version). The shape is the Rails engine's, rendered exactly as the PHP
/// and Python engines render it (datetime columns, JSON as text), so a database migrated by
/// another engine is served unchanged. Run the statements through the host's own migration
/// workflow (an EF Core migration's <c>migrationBuilder.Sql</c>, FluentMigrator, DbUp, a
/// script); the engine refuses to serve a database stamped with a NEWER schema version.
/// <para>
/// SQL Server: text columns are NVARCHAR so the driver's NVARCHAR parameters seek the
/// indexes without an implicit conversion; the identity columns (reference, payment_hash,
/// client_ip, the meta key) use the binary collation <c>Latin1_General_100_BIN2</c>, so
/// references compare exactly, as they do on PostgreSQL and SQLite; JSON is NVARCHAR(MAX);
/// datetimes are DATETIME2(6) holding UTC.
/// </para>
/// <para>
/// MySQL: the JSON columns and the meta value are MEDIUMTEXT, as in the JS engine (TEXT stops at
/// 64 KiB, below a reconcile checkpoint's 128 KiB); <see cref="UpgradeStatements"/> widens
/// tables an older release created as TEXT.
/// </para>
/// There is deliberately NO unique index over live attempts: liveness is time-dependent, so
/// the repository enforces it inside the per-reference lock.
/// </summary>
public static partial class PaymentsSchema
{
    public const int SchemaVersion = 1;
    public const string DefaultTable = "openreceive_payments";
    public const string DefaultMetaTable = "openreceive_meta";
    public static readonly IReadOnlyList<string> Statuses = new[] { "pending", "settled", "expired", "failed", "attention" };

    /// <summary>The binary collation SQL Server identity columns use.</summary>
    public const string SqlServerBinaryCollation = "Latin1_General_100_BIN2";

    /// <summary>
    /// MySQL and MariaDB table options, the same as the JS engine's DDL: InnoDB for the row
    /// locks, and a binary collation so a reference is compared exactly, as PostgreSQL and SQLite
    /// compare it, instead of ignoring case and accents (the server default). A table an older
    /// release created keeps its collation; the repository filters on the exact reference too.
    /// </summary>
    public const string MySqlTableOptions = "ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin";

    [GeneratedRegex("^[A-Za-z_][A-Za-z0-9_]*$")]
    private static partial Regex Identifier();

    public static IReadOnlyList<string> Statements(SqlDialect dialect, string table = DefaultTable, string metaTable = DefaultMetaTable)
    {
        AssertIdentifier(table);
        AssertIdentifier(metaTable);
        var statusList = "'" + string.Join("', '", Statuses) + "'";
        var version = SchemaVersion.ToString(System.Globalization.CultureInfo.InvariantCulture);
        return dialect switch
        {
            SqlDialect.Postgres => new[]
            {
                $"CREATE TABLE IF NOT EXISTS {table} (\n"
                + "  id BIGSERIAL PRIMARY KEY,\n"
                + "  reference VARCHAR(255) NOT NULL,\n"
                + "  payment_hash VARCHAR(64) NOT NULL,\n"
                + "  status VARCHAR(255) NOT NULL DEFAULT 'pending',\n"
                + "  status_reason VARCHAR(255),\n"
                + "  paid_at TIMESTAMP(6),\n"
                + "  expires_at TIMESTAMP(6) NOT NULL,\n"
                + "  checkout_data TEXT NOT NULL,\n"
                + "  swap_data TEXT,\n"
                + "  client_ip VARCHAR(255),\n"
                + "  inserted_at TIMESTAMP(6) NOT NULL,\n"
                + "  created_at TIMESTAMP(6) NOT NULL,\n"
                + "  updated_at TIMESTAMP(6) NOT NULL,\n"
                + $"  CONSTRAINT {table}_status_check CHECK (status IN ({statusList})),\n"
                + $"  CONSTRAINT {table}_payment_hash_check CHECK (payment_hash ~ '^[0-9a-f]{{64}}$')\n"
                + ")",
                $"CREATE UNIQUE INDEX IF NOT EXISTS index_{table}_on_payment_hash ON {table} (payment_hash)",
                $"CREATE INDEX IF NOT EXISTS index_{table}_on_reference_and_created_at ON {table} (reference, created_at)",
                $"CREATE INDEX IF NOT EXISTS index_{table}_on_status_and_created_at ON {table} (status, created_at)",
                $"CREATE INDEX IF NOT EXISTS index_{table}_on_client_ip_and_inserted_at ON {table} (client_ip, inserted_at)",
                $"CREATE TABLE IF NOT EXISTS {metaTable} (\n"
                + "  key VARCHAR(255) PRIMARY KEY,\n"
                + "  value TEXT NOT NULL,\n"
                + "  rev BIGINT NOT NULL DEFAULT 0\n"
                + ")",
                $"INSERT INTO {metaTable} (key, value, rev) VALUES ('schema_version', '{version}', 0) ON CONFLICT (key) DO NOTHING",
            },
            SqlDialect.MySql => new[]
            {
                // MySQL has no CREATE INDEX IF NOT EXISTS, so the indexes ride inside the table statement.
                $"CREATE TABLE IF NOT EXISTS {table} (\n"
                + "  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,\n"
                + "  reference VARCHAR(255) NOT NULL,\n"
                + "  payment_hash VARCHAR(64) NOT NULL,\n"
                + "  status VARCHAR(255) NOT NULL DEFAULT 'pending',\n"
                + "  status_reason VARCHAR(255),\n"
                + "  paid_at DATETIME(6),\n"
                + "  expires_at DATETIME(6) NOT NULL,\n"
                + "  checkout_data MEDIUMTEXT NOT NULL,\n"
                + "  swap_data MEDIUMTEXT,\n"
                + "  client_ip VARCHAR(255),\n"
                + "  inserted_at DATETIME(6) NOT NULL,\n"
                + "  created_at DATETIME(6) NOT NULL,\n"
                + "  updated_at DATETIME(6) NOT NULL,\n"
                + $"  UNIQUE KEY index_{table}_on_payment_hash (payment_hash),\n"
                + $"  KEY index_{table}_on_reference_and_created_at (reference, created_at),\n"
                + $"  KEY index_{table}_on_status_and_created_at (status, created_at),\n"
                + $"  KEY index_{table}_on_client_ip_and_inserted_at (client_ip, inserted_at),\n"
                + $"  CONSTRAINT {table}_status_check CHECK (status IN ({statusList})),\n"
                + $"  CONSTRAINT {table}_payment_hash_check CHECK (payment_hash REGEXP '^[0-9a-f]{{64}}$')\n"
                + $") {MySqlTableOptions}",
                $"CREATE TABLE IF NOT EXISTS {metaTable} (\n"
                + "  `key` VARCHAR(191) NOT NULL PRIMARY KEY,\n"
                + "  value MEDIUMTEXT NOT NULL,\n"
                + "  rev BIGINT NOT NULL DEFAULT 0\n"
                + $") {MySqlTableOptions}",
                $"INSERT IGNORE INTO {metaTable} (`key`, value, rev) VALUES ('schema_version', '{version}', 0)",
            },
            SqlDialect.Sqlite => new[]
            {
                $"CREATE TABLE IF NOT EXISTS {table} (\n"
                + "  id INTEGER PRIMARY KEY AUTOINCREMENT,\n"
                + "  reference VARCHAR(255) NOT NULL,\n"
                + "  payment_hash VARCHAR(64) NOT NULL,\n"
                + "  status VARCHAR(255) NOT NULL DEFAULT 'pending',\n"
                + "  status_reason VARCHAR(255),\n"
                + "  paid_at DATETIME,\n"
                + "  expires_at DATETIME NOT NULL,\n"
                + "  checkout_data TEXT NOT NULL,\n"
                + "  swap_data TEXT,\n"
                + "  client_ip VARCHAR(255),\n"
                + "  inserted_at DATETIME NOT NULL,\n"
                + "  created_at DATETIME NOT NULL,\n"
                + "  updated_at DATETIME NOT NULL,\n"
                + $"  CONSTRAINT {table}_status_check CHECK (status IN ({statusList})),\n"
                + $"  CONSTRAINT {table}_payment_hash_check CHECK (length(payment_hash) = 64 AND payment_hash NOT GLOB '*[^0-9a-f]*')\n"
                + ")",
                $"CREATE UNIQUE INDEX IF NOT EXISTS index_{table}_on_payment_hash ON {table} (payment_hash)",
                $"CREATE INDEX IF NOT EXISTS index_{table}_on_reference_and_created_at ON {table} (reference, created_at)",
                $"CREATE INDEX IF NOT EXISTS index_{table}_on_status_and_created_at ON {table} (status, created_at)",
                $"CREATE INDEX IF NOT EXISTS index_{table}_on_client_ip_and_inserted_at ON {table} (client_ip, inserted_at)",
                $"CREATE TABLE IF NOT EXISTS {metaTable} (\n"
                + "  key VARCHAR(255) NOT NULL PRIMARY KEY,\n"
                + "  value TEXT NOT NULL,\n"
                + "  rev BIGINT NOT NULL DEFAULT 0\n"
                + ")",
                $"INSERT OR IGNORE INTO {metaTable} (key, value, rev) VALUES ('schema_version', '{version}', 0)",
            },
            SqlDialect.SqlServer => SqlServerStatements(table, metaTable, statusList, version),
            _ => throw new ArgumentOutOfRangeException(nameof(dialect)),
        };
    }

    private static string[] SqlServerStatements(string table, string metaTable, string statusList, string version)
    {
        const string bin = SqlServerBinaryCollation;
        string Index(string name, string definition) =>
            $"IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'{name}' AND object_id = OBJECT_ID(N'{table}'))\n{definition}";
        return new[]
        {
            // T-SQL has no CREATE TABLE IF NOT EXISTS; the guard keeps every statement re-runnable.
            $"IF OBJECT_ID(N'{table}', N'U') IS NULL\n"
            + $"CREATE TABLE {table} (\n"
            + "  id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,\n"
            + $"  reference NVARCHAR(255) COLLATE {bin} NOT NULL,\n"
            + $"  payment_hash NVARCHAR(64) COLLATE {bin} NOT NULL,\n"
            + $"  status NVARCHAR(255) NOT NULL CONSTRAINT {table}_status_default DEFAULT 'pending',\n"
            + "  status_reason NVARCHAR(255) NULL,\n"
            + "  paid_at DATETIME2(6) NULL,\n"
            + "  expires_at DATETIME2(6) NOT NULL,\n"
            + "  checkout_data NVARCHAR(MAX) NOT NULL,\n"
            + "  swap_data NVARCHAR(MAX) NULL,\n"
            + $"  client_ip NVARCHAR(255) COLLATE {bin} NULL,\n"
            + "  inserted_at DATETIME2(6) NOT NULL,\n"
            + "  created_at DATETIME2(6) NOT NULL,\n"
            + "  updated_at DATETIME2(6) NOT NULL,\n"
            + $"  CONSTRAINT {table}_status_check CHECK (status IN ({statusList})),\n"
            // Under the column's binary collation the class [^0-9a-f] is exact code points.
            + $"  CONSTRAINT {table}_payment_hash_check CHECK (LEN(payment_hash) = 64 AND payment_hash NOT LIKE '%[^0-9a-f]%')\n"
            + ")",
            Index($"index_{table}_on_payment_hash", $"CREATE UNIQUE INDEX index_{table}_on_payment_hash ON {table} (payment_hash)"),
            Index($"index_{table}_on_reference_and_created_at", $"CREATE INDEX index_{table}_on_reference_and_created_at ON {table} (reference, created_at)"),
            Index($"index_{table}_on_status_and_created_at", $"CREATE INDEX index_{table}_on_status_and_created_at ON {table} (status, created_at)"),
            Index($"index_{table}_on_client_ip_and_inserted_at", $"CREATE INDEX index_{table}_on_client_ip_and_inserted_at ON {table} (client_ip, inserted_at)"),
            $"IF OBJECT_ID(N'{metaTable}', N'U') IS NULL\n"
            + $"CREATE TABLE {metaTable} (\n"
            + $"  [key] NVARCHAR(255) COLLATE {bin} NOT NULL PRIMARY KEY,\n"
            + "  value NVARCHAR(MAX) NOT NULL,\n"
            + $"  rev BIGINT NOT NULL CONSTRAINT {metaTable}_rev_default DEFAULT 0\n"
            + ")",
            $"IF NOT EXISTS (SELECT 1 FROM {metaTable} WHERE [key] = N'schema_version')\n"
            + $"INSERT INTO {metaTable} ([key], value, rev) VALUES (N'schema_version', N'{version}', 0)",
        };
    }

    /// <summary>
    /// Brings tables an older release created up to <see cref="Statements"/>, for a migration
    /// added after the one that created them. Only MySQL changed: its JSON columns and the meta
    /// value were TEXT (64 KiB), which a reconcile checkpoint (up to 128 KiB) or a large
    /// snapshot outgrows, so they become MEDIUMTEXT. Re-running them is harmless; other
    /// dialects need nothing.
    /// </summary>
    public static IReadOnlyList<string> UpgradeStatements(SqlDialect dialect, string table = DefaultTable, string metaTable = DefaultMetaTable)
    {
        AssertIdentifier(table);
        AssertIdentifier(metaTable);
        return dialect == SqlDialect.MySql
            ? new[]
            {
                $"ALTER TABLE {table} MODIFY checkout_data MEDIUMTEXT NOT NULL, MODIFY swap_data MEDIUMTEXT NULL",
                $"ALTER TABLE {metaTable} MODIFY value MEDIUMTEXT NOT NULL",
            }
            : Array.Empty<string>();
    }

    /// <summary><c>DROP TABLE</c> statements for a migration's <c>Down</c>.</summary>
    public static IReadOnlyList<string> DropStatements(SqlDialect dialect, string table = DefaultTable, string metaTable = DefaultMetaTable)
    {
        AssertIdentifier(table);
        AssertIdentifier(metaTable);
        // SQL Server 2016+ and every other dialect accept DROP TABLE IF EXISTS.
        return new[] { $"DROP TABLE IF EXISTS {table}", $"DROP TABLE IF EXISTS {metaTable}" };
    }

    /// <summary>Run every statement (a convenience for tests, scripts and hosts without a migration tool).</summary>
    public static async Task MigrateAsync(IOpenReceiveDatabase database, string table = DefaultTable, string metaTable = DefaultMetaTable, CancellationToken cancellationToken = default)
    {
        await using var connection = await database.OpenConnectionAsync(cancellationToken).ConfigureAwait(false);
        var session = new DbSession(connection, null, database.Dialect);
        foreach (var statement in Statements(database.Dialect, table, metaTable))
        {
            await session.ExecuteAsync(statement, Array.Empty<object?>(), cancellationToken).ConfigureAwait(false);
        }
    }

    public static async Task DropAsync(IOpenReceiveDatabase database, string table = DefaultTable, string metaTable = DefaultMetaTable, CancellationToken cancellationToken = default)
    {
        await using var connection = await database.OpenConnectionAsync(cancellationToken).ConfigureAwait(false);
        var session = new DbSession(connection, null, database.Dialect);
        foreach (var statement in DropStatements(database.Dialect, table, metaTable))
        {
            await session.ExecuteAsync(statement, Array.Empty<object?>(), cancellationToken).ConfigureAwait(false);
        }
    }

    public static void AssertIdentifier(string name)
    {
        if (!Identifier().IsMatch(name)) throw new ArgumentException($"Unsafe SQL identifier: {name}");
    }
}
