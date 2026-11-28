using System.Data.Common;
using Microsoft.Data.SqlClient;
using MySqlConnector;
using Nop.Data;
using Nop.Data.Configuration;
using Npgsql;
using OpenReceive.Storage;

namespace Nop.Plugin.Payments.OpenReceive.Services;

/// <summary>
/// The store's own database for the engine's two tables: nopCommerce's DataSettings
/// (App_Data/appsettings.json, "ConnectionStrings") name the provider and the connection
/// string, and the engine opens its own pooled ADO.NET connections with the same driver
/// nopCommerce uses (Microsoft.Data.SqlClient, MySqlConnector, Npgsql). nopCommerce's
/// linq2db never sees these tables, and the engine never writes nopCommerce's.
/// </summary>
public static class StoreDatabase
{
    /// <summary>The engine's dialect for a nopCommerce data provider.</summary>
    public static SqlDialect DialectFor(DataProviderType provider) => provider switch
    {
        DataProviderType.SqlServer => SqlDialect.SqlServer,
        DataProviderType.MySql => SqlDialect.MySql,
        DataProviderType.PostgreSQL => SqlDialect.Postgres,
        _ => throw new NotSupportedException($"OpenReceive has no schema for nopCommerce's data provider {provider}."),
    };

    /// <summary>A new, unopened connection of the provider's own driver.</summary>
    public static DbConnection ConnectionFor(DataProviderType provider, string connectionString) => provider switch
    {
        DataProviderType.SqlServer => new SqlConnection(connectionString),
        DataProviderType.MySql => new MySqlConnection(connectionString),
        DataProviderType.PostgreSQL => new NpgsqlConnection(connectionString),
        _ => throw new NotSupportedException($"OpenReceive has no schema for nopCommerce's data provider {provider}."),
    };

    /// <summary>The engine's database handle over a nopCommerce data configuration.</summary>
    public static IOpenReceiveDatabase For(DataConfig config)
    {
        var provider = config.DataProvider;
        var connectionString = config.ConnectionString;
        return new OpenReceiveDatabase(() => ConnectionFor(provider, connectionString), DialectFor(provider));
    }

    /// <summary>The installed store's database, from nopCommerce's saved data settings.</summary>
    public static IOpenReceiveDatabase Current() => For(DataSettingsManager.LoadSettings());
}
