using System.Data;
using System.Data.Common;
using System.Globalization;
using System.Text;

namespace OpenReceive.Storage;

/// <summary>The SQL dialects the engine renders DDL and locks for.</summary>
public enum SqlDialect
{
    /// <summary>PostgreSQL (Npgsql).</summary>
    Postgres,
    /// <summary>MySQL 8 / MariaDB (MySqlConnector or MySql.Data).</summary>
    MySql,
    /// <summary>SQLite (Microsoft.Data.Sqlite).</summary>
    Sqlite,
    /// <summary>Microsoft SQL Server / Azure SQL (Microsoft.Data.SqlClient).</summary>
    SqlServer,
}

public static class SqlDialects
{
    /// <summary>The dialect name the other engines use: pgsql, mysql, sqlite, sqlserver.</summary>
    public static string Name(this SqlDialect dialect) => dialect switch
    {
        SqlDialect.Postgres => "pgsql",
        SqlDialect.MySql => "mysql",
        SqlDialect.Sqlite => "sqlite",
        SqlDialect.SqlServer => "sqlserver",
        _ => throw new ArgumentOutOfRangeException(nameof(dialect)),
    };

    public static SqlDialect Parse(string name) => name.Trim().ToLowerInvariant() switch
    {
        "pgsql" or "postgres" or "postgresql" or "npgsql" => SqlDialect.Postgres,
        "mysql" or "mariadb" => SqlDialect.MySql,
        "sqlite" => SqlDialect.Sqlite,
        "sqlserver" or "mssql" or "sqlclient" => SqlDialect.SqlServer,
        _ => throw new ArgumentException($"OpenReceive has no schema for dialect {name}; use pgsql, mysql, sqlite or sqlserver."),
    };

    /// <summary>
    /// The dialect of an EF Core provider, from <c>migrationBuilder.ActiveProvider</c> (or
    /// <c>Database.ProviderName</c>): Npgsql, Pomelo or Oracle's MySQL provider, SQLite and
    /// SQL Server. A migration that renders <c>PaymentsSchema.Statements</c> through it runs
    /// on whichever database the app migrates, so one migration serves a SQLite test run and a
    /// PostgreSQL production. Unknown providers are refused.
    /// </summary>
    public static SqlDialect FromEfCoreProvider(string? providerName) => providerName switch
    {
        "Npgsql.EntityFrameworkCore.PostgreSQL" => SqlDialect.Postgres,
        "Pomelo.EntityFrameworkCore.MySql" or "MySql.EntityFrameworkCore" or "MySql.Data.EntityFrameworkCore" => SqlDialect.MySql,
        "Microsoft.EntityFrameworkCore.Sqlite" => SqlDialect.Sqlite,
        "Microsoft.EntityFrameworkCore.SqlServer" => SqlDialect.SqlServer,
        _ => throw new ArgumentException($"OpenReceive has no schema for the EF Core provider {providerName ?? "(none)"}; it supports Npgsql, Pomelo or MySql.EntityFrameworkCore, Sqlite and SqlServer. Use PaymentsSchema.Statements(SqlDialect.…) with the dialect your database speaks."),
    };

    /// <summary>The dialect of an ADO.NET connection, from its provider type. Unknown providers are refused.</summary>
    public static SqlDialect Detect(DbConnection connection)
    {
        var type = connection.GetType().FullName ?? "";
        if (type.StartsWith("Npgsql.", StringComparison.Ordinal)) return SqlDialect.Postgres;
        if (type.StartsWith("MySqlConnector.", StringComparison.Ordinal) || type.StartsWith("MySql.Data.", StringComparison.Ordinal)) return SqlDialect.MySql;
        if (type.StartsWith("Microsoft.Data.Sqlite.", StringComparison.Ordinal) || type.StartsWith("System.Data.SQLite.", StringComparison.Ordinal)) return SqlDialect.Sqlite;
        if (type.StartsWith("Microsoft.Data.SqlClient.", StringComparison.Ordinal) || type.StartsWith("System.Data.SqlClient.", StringComparison.Ordinal)) return SqlDialect.SqlServer;
        throw new ArgumentException($"OpenReceive supports Npgsql, MySqlConnector, Microsoft.Data.Sqlite and Microsoft.Data.SqlClient connections; got {type}. Pass the dialect explicitly if this provider speaks one of them.");
    }
}

/// <summary>
/// The seam between the engine and the host's database: a dialect and a way to open a
/// connection. The host passes its own connection factory or <see cref="DbDataSource"/>;
/// OpenReceive never needs a separate database. Every engine operation opens, uses and
/// disposes one pooled connection.
/// </summary>
public interface IOpenReceiveDatabase
{
    SqlDialect Dialect { get; }

    /// <summary>A new, OPEN connection the caller disposes.</summary>
    Task<DbConnection> OpenConnectionAsync(CancellationToken cancellationToken = default);
}

/// <summary>The shipped <see cref="IOpenReceiveDatabase"/>: a connection factory plus a dialect detected from it.</summary>
public sealed class OpenReceiveDatabase : IOpenReceiveDatabase
{
    private readonly Func<DbConnection> _factory;

    public SqlDialect Dialect { get; }

    /// <param name="factory">Returns a new connection (opened or not) each call; typically <c>() =&gt; new NpgsqlConnection(cs)</c>.</param>
    /// <param name="dialect">Detected from the connection type when omitted.</param>
    public OpenReceiveDatabase(Func<DbConnection> factory, SqlDialect? dialect = null)
    {
        _factory = factory;
        if (dialect is { } given)
        {
            Dialect = given;
        }
        else
        {
            using var probe = factory();
            Dialect = SqlDialects.Detect(probe);
        }
    }

    public static OpenReceiveDatabase FromDataSource(DbDataSource dataSource, SqlDialect? dialect = null) =>
        new(dataSource.CreateConnection, dialect);

    public async Task<DbConnection> OpenConnectionAsync(CancellationToken cancellationToken = default)
    {
        var connection = _factory();
        try
        {
            if (connection.State != ConnectionState.Open) await connection.OpenAsync(cancellationToken).ConfigureAwait(false);
            return connection;
        }
        catch
        {
            await connection.DisposeAsync().ConfigureAwait(false);
            throw;
        }
    }
}

/// <summary>
/// One open connection, optionally inside a transaction, with the engine's tiny query API:
/// positional <c>?</c> placeholders on every dialect (rewritten to named parameters), rows
/// as case-insensitive dictionaries. The host's <c>OnPaidAsync</c> receives the settlement
/// session: statements run through it (or through <see cref="CreateCommand"/>) commit
/// together with the payment record.
/// </summary>
public sealed class DbSession
{
    public DbConnection Connection { get; }
    public DbTransaction? Transaction { get; }
    public SqlDialect Dialect { get; }

    public DbSession(DbConnection connection, DbTransaction? transaction, SqlDialect dialect)
    {
        Connection = connection;
        Transaction = transaction;
        Dialect = dialect;
    }

    public Task<IReadOnlyList<IReadOnlyDictionary<string, object?>>> QueryAsync(string sql, params object?[] args) =>
        QueryAsync(sql, args, CancellationToken.None);

    public async Task<IReadOnlyList<IReadOnlyDictionary<string, object?>>> QueryAsync(string sql, object?[] args, CancellationToken cancellationToken)
    {
        await using var command = CreateCommand(sql, args);
        await using var reader = await command.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
        var rows = new List<IReadOnlyDictionary<string, object?>>();
        while (await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
        {
            var row = new Dictionary<string, object?>(StringComparer.OrdinalIgnoreCase);
            for (var i = 0; i < reader.FieldCount; i++)
            {
                var value = reader.GetValue(i);
                row[reader.GetName(i)] = value is DBNull ? null : value;
            }
            rows.Add(row);
        }
        return rows;
    }

    public Task<int> ExecuteAsync(string sql, params object?[] args) => ExecuteAsync(sql, args, CancellationToken.None);

    public async Task<int> ExecuteAsync(string sql, object?[] args, CancellationToken cancellationToken)
    {
        await using var command = CreateCommand(sql, args);
        return await command.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
    }

    /// <summary>A command bound to this session's connection and transaction, with <c>?</c> placeholders bound in order.</summary>
    public DbCommand CreateCommand(string sql, params object?[] args)
    {
        var command = Connection.CreateCommand();
        command.Transaction = Transaction;
        command.CommandText = RewritePlaceholders(sql, args.Length);
        for (var i = 0; i < args.Length; i++)
        {
            var parameter = command.CreateParameter();
            parameter.ParameterName = $"@p{i}";
            BindValue(parameter, args[i]);
            command.Parameters.Add(parameter);
        }
        return command;
    }

    private void BindValue(DbParameter parameter, object? value)
    {
        switch (value)
        {
            case null:
                parameter.Value = DBNull.Value;
                break;
            case DbTimestamp stamp:
                if (Dialect == SqlDialect.Sqlite)
                {
                    parameter.DbType = DbType.String;
                    parameter.Value = Timestamps.ToText(stamp.UnixSeconds);
                }
                else
                {
                    parameter.DbType = Dialect == SqlDialect.MySql ? DbType.DateTime : DbType.DateTime2;
                    parameter.Value = Timestamps.ToDateTime(stamp.UnixSeconds);
                }
                break;
            case long l:
                parameter.DbType = DbType.Int64;
                parameter.Value = l;
                break;
            case int i:
                parameter.DbType = DbType.Int32;
                parameter.Value = i;
                break;
            case string s:
                parameter.DbType = DbType.String;
                parameter.Value = s;
                break;
            default:
                parameter.Value = value;
                break;
        }
    }

    /// <summary>Positional <c>?</c> → <c>@p0..</c>, skipping quoted literals and identifiers.</summary>
    internal static string RewritePlaceholders(string sql, int expected)
    {
        var builder = new StringBuilder(sql.Length + 8);
        var index = 0;
        char? quote = null;
        foreach (var c in sql)
        {
            if (quote is { } q)
            {
                builder.Append(c);
                if (c == q) quote = null;
                continue;
            }
            if (c is '\'' or '"' or '`')
            {
                quote = c;
                builder.Append(c);
                continue;
            }
            if (c == '?')
            {
                builder.Append("@p").Append(index.ToString(CultureInfo.InvariantCulture));
                index++;
                continue;
            }
            builder.Append(c);
        }
        if (index != expected) throw new ArgumentException($"SQL has {index} placeholders but {expected} arguments were bound.");
        return builder.ToString();
    }
}

/// <summary>A unix-seconds instant bound as the dialect's datetime column type.</summary>
public readonly record struct DbTimestamp(long UnixSeconds);
