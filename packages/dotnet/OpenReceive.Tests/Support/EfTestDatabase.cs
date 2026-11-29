using System.Data.Common;
using System.Security.Cryptography;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Npgsql;

namespace OpenReceive.Tests;

/// <summary>
/// A throwaway database an EF Core context and the engine share under the DEFAULT table names:
/// a SQLite temp file, a PostgreSQL schema on the search path, or a SQL Server database, one
/// per test. MySQL is left out: EF Core 10 has no MySqlConnector provider yet, and the engine's
/// MySQL connection must be the provider's own type for a DbContext to join its transaction.
/// </summary>
public sealed class EfTestDatabase : IAsyncDisposable
{
    public static readonly string[] AllDialects = { "sqlite", "pgsql", "sqlserver" };

    public static TheoryData<string> Dialects()
    {
        var data = new TheoryData<string>();
        foreach (var dialect in AllDialects) data.Add(dialect);
        return data;
    }

    private readonly Func<Task> _drop;

    public string Dialect { get; }
    public string ConnectionString { get; }

    private EfTestDatabase(string dialect, string connectionString, Func<Task> drop)
    {
        Dialect = dialect;
        ConnectionString = connectionString;
        _drop = drop;
    }

    /// <summary>A new ADO.NET connection: what the engine is given through options.UseConnection.</summary>
    public DbConnection Connect() => Dialect switch
    {
        "sqlite" => new SqliteConnection(ConnectionString),
        "pgsql" => new NpgsqlConnection(ConnectionString),
        _ => new Microsoft.Data.SqlClient.SqlConnection(ConnectionString),
    };

    /// <summary>The same database for EF Core.</summary>
    public DbContextOptionsBuilder Configure(DbContextOptionsBuilder options) => Dialect switch
    {
        "sqlite" => options.UseSqlite(ConnectionString),
        "pgsql" => options.UseNpgsql(ConnectionString),
        _ => options.UseSqlServer(ConnectionString),
    };

    public static async Task<EfTestDatabase> CreateAsync(string dialect)
    {
        TestDb.RequireDialect(dialect);
        var suffix = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(5));
        switch (dialect)
        {
            case "sqlite":
            {
                var path = Path.Combine(Path.GetTempPath(), $"openreceive-ef-{suffix}.sqlite");
                var cs = new SqliteConnectionStringBuilder { DataSource = path, Pooling = false, DefaultTimeout = 30 }.ToString();
                return new EfTestDatabase(dialect, cs, () =>
                {
                    SqliteConnection.ClearAllPools();
                    foreach (var file in new[] { path, path + "-journal", path + "-wal", path + "-shm" })
                    {
                        try
                        {
                            File.Delete(file);
                        }
                        catch (IOException)
                        {
                        }
                    }
                    return Task.CompletedTask;
                });
            }
            case "pgsql":
            {
                var server = TestDb.ConnectionString(dialect)!;
                var schema = $"ef_{suffix}";
                await using (var admin = new NpgsqlConnection(server))
                {
                    await admin.OpenAsync();
                    await using var create = admin.CreateCommand();
                    create.CommandText = $"CREATE SCHEMA {schema}";
                    await create.ExecuteNonQueryAsync();
                }
                var cs = new NpgsqlConnectionStringBuilder(server) { SearchPath = schema }.ToString();
                return new EfTestDatabase(dialect, cs, async () =>
                {
                    NpgsqlConnection.ClearAllPools();
                    await using var admin = new NpgsqlConnection(server);
                    await admin.OpenAsync();
                    await using var drop = admin.CreateCommand();
                    drop.CommandText = $"DROP SCHEMA IF EXISTS {schema} CASCADE";
                    await drop.ExecuteNonQueryAsync();
                });
            }
            case "sqlserver":
            {
                var server = TestDb.ConnectionString(dialect)!;
                var database = $"ef_{suffix}";
                await using (var admin = new Microsoft.Data.SqlClient.SqlConnection(server))
                {
                    await admin.OpenAsync();
                    await using var create = admin.CreateCommand();
                    create.CommandText = $"CREATE DATABASE [{database}]";
                    await create.ExecuteNonQueryAsync();
                }
                var cs = new Microsoft.Data.SqlClient.SqlConnectionStringBuilder(server) { InitialCatalog = database }.ToString();
                return new EfTestDatabase(dialect, cs, async () =>
                {
                    Microsoft.Data.SqlClient.SqlConnection.ClearAllPools();
                    await using var admin = new Microsoft.Data.SqlClient.SqlConnection(server);
                    await admin.OpenAsync();
                    await using var drop = admin.CreateCommand();
                    drop.CommandText = $"ALTER DATABASE [{database}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [{database}]";
                    await drop.ExecuteNonQueryAsync();
                });
            }
            default:
                throw new ArgumentOutOfRangeException(nameof(dialect));
        }
    }

    public async ValueTask DisposeAsync()
    {
        try
        {
            await _drop();
        }
        catch (DbException)
        {
        }
    }
}
