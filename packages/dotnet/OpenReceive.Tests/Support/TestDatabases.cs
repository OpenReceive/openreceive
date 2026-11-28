using System.Data.Common;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Data.Sqlite;
using MySqlConnector;
using Npgsql;
using OpenReceive.Storage;

namespace OpenReceive.Tests;

/// <summary>
/// One throwaway ledger per test: SQLite in a temp file always; PostgreSQL, MySQL and SQL
/// Server when OPENRECEIVE_TEST_PGSQL / _MYSQL / _SQLSERVER hold connection strings. Each
/// ledger uses its own table names, so tests on one server run in parallel.
/// </summary>
public sealed class TestDb : IAsyncDisposable
{
    public static readonly string[] AllDialects = { "sqlite", "pgsql", "mysql", "sqlserver" };

    public static TheoryData<string> Dialects()
    {
        var data = new TheoryData<string>();
        foreach (var dialect in AllDialects) data.Add(dialect);
        return data;
    }

    public static string? ConnectionString(string dialect) => dialect switch
    {
        "pgsql" => Environment.GetEnvironmentVariable("OPENRECEIVE_TEST_PGSQL"),
        "mysql" => Environment.GetEnvironmentVariable("OPENRECEIVE_TEST_MYSQL"),
        "sqlserver" => Environment.GetEnvironmentVariable("OPENRECEIVE_TEST_SQLSERVER"),
        _ => null,
    };

    /// <summary>Skips the calling test when the dialect's server is not configured.</summary>
    public static void RequireDialect(string dialect)
    {
        if (dialect == "sqlite") return;
        Assert.SkipWhen(string.IsNullOrWhiteSpace(ConnectionString(dialect)), $"{dialect}: set OPENRECEIVE_TEST_{dialect.ToUpperInvariant()} to run this dialect (docker/test-unit.sh does).");
    }

    private readonly string? _sqlitePath;

    public IOpenReceiveDatabase Database { get; }
    public string Table { get; }
    public string MetaTable { get; }
    public string Dialect { get; }

    private TestDb(string dialect, IOpenReceiveDatabase database, string table, string metaTable, string? sqlitePath)
    {
        Dialect = dialect;
        Database = database;
        Table = table;
        MetaTable = metaTable;
        _sqlitePath = sqlitePath;
    }

    /// <summary>A migrated ledger. Default table names when <paramref name="defaultNames"/> (only safe on a private SQLite file).</summary>
    public static async Task<TestDb> CreateAsync(string dialect, bool migrate = true, bool defaultNames = false)
    {
        RequireDialect(dialect);
        var suffix = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(5));
        string? path = null;
        Func<DbConnection> factory;
        switch (dialect)
        {
            case "sqlite":
                path = Path.Combine(Path.GetTempPath(), $"openreceive-test-{suffix}.sqlite");
                var cs = new SqliteConnectionStringBuilder { DataSource = path, Pooling = false, DefaultTimeout = 30 }.ToString();
                factory = () => new SqliteConnection(cs);
                break;
            case "pgsql":
                factory = () => new NpgsqlConnection(ConnectionString(dialect));
                break;
            case "mysql":
                factory = () => new MySqlConnection(ConnectionString(dialect));
                break;
            case "sqlserver":
                factory = () => new Microsoft.Data.SqlClient.SqlConnection(ConnectionString(dialect));
                break;
            default:
                throw new ArgumentOutOfRangeException(nameof(dialect));
        }
        var db = new OpenReceiveDatabase(factory);
        var table = defaultNames || dialect == "sqlite" ? PaymentsSchema.DefaultTable : $"orp_{suffix}";
        var meta = defaultNames || dialect == "sqlite" ? PaymentsSchema.DefaultMetaTable : $"orm_{suffix}";
        var testDb = new TestDb(dialect, db, table, meta, path);
        if (migrate) await PaymentsSchema.MigrateAsync(db, table, meta);
        return testDb;
    }

    public SqlPaymentRepository Repository(Func<long>? clock = null) => new(Database, clock, Table, MetaTable);

    public async Task<int> ExecuteAsync(string sql, params object?[] args)
    {
        await using var connection = await Database.OpenConnectionAsync();
        return await new DbSession(connection, null, Database.Dialect).ExecuteAsync(sql, args, CancellationToken.None);
    }

    public async Task<IReadOnlyList<IReadOnlyDictionary<string, object?>>> QueryAsync(string sql, params object?[] args)
    {
        await using var connection = await Database.OpenConnectionAsync();
        return await new DbSession(connection, null, Database.Dialect).QueryAsync(sql, args, CancellationToken.None);
    }

    public async Task<long> CountAsync(string where = "1 = 1", params object?[] args) =>
        Convert.ToInt64((await QueryAsync($"SELECT COUNT(*) AS n FROM {Table} WHERE {where}", args))[0]["n"]);

    public async ValueTask DisposeAsync()
    {
        if (_sqlitePath is not null)
        {
            SqliteConnection.ClearAllPools();
            foreach (var file in new[] { _sqlitePath, _sqlitePath + "-journal", _sqlitePath + "-wal", _sqlitePath + "-shm" })
            {
                try
                {
                    File.Delete(file);
                }
                catch (IOException)
                {
                }
            }
            return;
        }
        try
        {
            await PaymentsSchema.DropAsync(Database, Table, MetaTable);
        }
        catch (DbException)
        {
        }
    }

    // ----- fixtures shared by the storage tests (the PHP DatabaseCase helpers) -----

    public static System.Text.Json.Nodes.JsonObject Checkout(string reference, string hash, long createdAt = 1_000, long expiresAt = 1_600, string? source = null)
    {
        var checkout = new System.Text.Json.Nodes.JsonObject
        {
            ["reference"] = reference,
            ["payment_hash"] = hash,
            ["bolt11"] = "lnbc" + hash[..8],
            ["amount_msats"] = 1000,
            ["created_at"] = createdAt,
            ["expires_at"] = expiresAt,
            ["fiat_quote"] = null,
        };
        if (source is not null) checkout["created_at_source"] = source;
        return checkout;
    }

    public static string Hash(string seed) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(seed)));

    public static string Counter(long id) => id.ToString("x").PadLeft(64, '0');

    public static System.Text.Json.Nodes.JsonObject SwapData(string asset, long expiresAt = 1_900) => new()
    {
        ["version"] = 1,
        ["provider_order"] = new System.Text.Json.Nodes.JsonObject
        {
            ["provider"] = "fixedfloat",
            ["provider_order_id"] = "o-" + asset,
            ["provider_token"] = "t",
            ["pay_in_asset"] = asset,
            ["deposit_address"] = "addr",
            ["deposit_amount"] = "1.05",
            ["expires_at"] = expiresAt,
            ["state"] = "awaiting_deposit",
        },
    };
}
