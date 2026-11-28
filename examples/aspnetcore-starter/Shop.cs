using System.Data.Common;
using System.Globalization;
using System.Security.Cryptography;
using OpenReceive.Storage;

namespace Shop;

/// <summary>
/// The shop's one product. Prices are decimal strings: OpenReceive converts the order's own
/// amount into the Lightning invoice and never reads a price from the browser.
/// </summary>
public static class Catalog
{
    public const string ProductName = "Demo sticker";
    public const string Price = "5.00";
    public const string Currency = "USD";
}

public sealed record Order(string Id, string Visitor, string ProductName, string Amount, string Currency, string Status)
{
    public bool Paid => Status == "paid";
}

/// <summary>
/// A random id in a long-lived HttpOnly cookie says which browser placed an order: the payer
/// can come back to a pending payment or a swap refund weeks later. It is not a secret of the
/// shop's and grants nothing but this browser's own orders.
/// </summary>
public static class Visitor
{
    public const string CookieName = "visitor";

    public static string? Read(HttpContext context) =>
        context.Request.Cookies.TryGetValue(CookieName, out var value)
        && value.Length == 32 && value.All(Uri.IsHexDigit) ? value : null;

    public static string Ensure(HttpContext context)
    {
        if (Read(context) is { } existing) return existing;
        var visitor = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(16));
        context.Response.Cookies.Append(CookieName, visitor, new CookieOptions
        {
            HttpOnly = true,
            Secure = context.Request.IsHttps,
            SameSite = SameSiteMode.Lax,
            MaxAge = TimeSpan.FromDays(30),
            IsEssential = true,
        });
        return visitor;
    }
}

/// <summary>
/// The shop's database: its own orders table, and the same connection factory the OpenReceive
/// engine uses for its two tables. Plain ADO.NET, so any of the four drivers fits.
/// </summary>
public sealed class ShopDb
{
    private readonly Func<DbConnection> _connect;

    public ShopDb(Func<DbConnection> connect)
    {
        _connect = connect;
        using var probe = connect();
        Dialect = SqlDialects.Detect(probe);
    }

    public SqlDialect Dialect { get; }

    public async Task<DbConnection> OpenAsync(CancellationToken cancellationToken = default)
    {
        var connection = _connect();
        await connection.OpenAsync(cancellationToken);
        return connection;
    }

    /// <summary>
    /// The shop's orders table and OpenReceive's two tables, at every start. Every statement is
    /// idempotent. An app with a migration tool runs the same statements from a migration.
    /// </summary>
    public async Task CreateTablesAsync(CancellationToken cancellationToken = default)
    {
        await using var connection = await OpenAsync(cancellationToken);
        var statements = new List<string>();
        // SQLite: one writer at a time either way, but readers no longer wait for it.
        if (Dialect == SqlDialect.Sqlite) statements.Add("PRAGMA journal_mode=WAL");
        statements.Add(OrdersTable(Dialect));
        statements.AddRange(PaymentsSchema.Statements(Dialect));
        foreach (var sql in statements)
        {
            await using var command = connection.CreateCommand();
            command.CommandText = sql;
            await command.ExecuteNonQueryAsync(cancellationToken);
        }
    }

    private static string OrdersTable(SqlDialect dialect) => dialect switch
    {
        SqlDialect.SqlServer =>
            """
            IF OBJECT_ID(N'orders', N'U') IS NULL
            CREATE TABLE orders (
              id NVARCHAR(36) NOT NULL PRIMARY KEY,
              visitor NVARCHAR(64) NOT NULL,
              product_name NVARCHAR(200) NOT NULL,
              amount NVARCHAR(32) NOT NULL,
              currency NVARCHAR(3) NOT NULL,
              status NVARCHAR(32) NOT NULL DEFAULT 'awaiting_payment',
              paid_at BIGINT NULL,
              created_at NVARCHAR(32) NOT NULL
            )
            """,
        _ =>
            """
            CREATE TABLE IF NOT EXISTS orders (
              id VARCHAR(36) NOT NULL PRIMARY KEY,
              visitor VARCHAR(64) NOT NULL,
              product_name VARCHAR(200) NOT NULL,
              amount VARCHAR(32) NOT NULL,
              currency VARCHAR(3) NOT NULL,
              status VARCHAR(32) NOT NULL DEFAULT 'awaiting_payment',
              paid_at BIGINT NULL,
              created_at VARCHAR(32) NOT NULL
            )
            """,
    };

    /// <summary>Creates the order first; its id is the OpenReceive reference.</summary>
    public async Task<string> CreateOrderAsync(string visitor, CancellationToken cancellationToken = default)
    {
        var id = Guid.NewGuid().ToString();
        await using var connection = await OpenAsync(cancellationToken);
        await using var command = connection.CreateCommand();
        command.CommandText =
            "INSERT INTO orders (id, visitor, product_name, amount, currency, created_at) "
            + "VALUES (@id, @visitor, @product, @amount, @currency, @created)";
        Add(command, "@id", id);
        Add(command, "@visitor", visitor);
        Add(command, "@product", Catalog.ProductName);
        Add(command, "@amount", Catalog.Price);
        Add(command, "@currency", Catalog.Currency);
        Add(command, "@created", DateTimeOffset.UtcNow.ToString("O", CultureInfo.InvariantCulture));
        await command.ExecuteNonQueryAsync(cancellationToken);
        return id;
    }

    public async Task<Order?> FindOrderAsync(string id, CancellationToken cancellationToken = default)
    {
        await using var connection = await OpenAsync(cancellationToken);
        await using var command = connection.CreateCommand();
        command.CommandText = "SELECT id, visitor, product_name, amount, currency, status FROM orders WHERE id = @id";
        Add(command, "@id", id);
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        if (!await reader.ReadAsync(cancellationToken)) return null;
        return new Order(reader.GetString(0), reader.GetString(1), reader.GetString(2), reader.GetString(3), reader.GetString(4), reader.GetString(5));
    }

    private static void Add(DbCommand command, string name, object value)
    {
        var parameter = command.CreateParameter();
        parameter.ParameterName = name;
        parameter.Value = value;
        command.Parameters.Add(parameter);
    }
}
