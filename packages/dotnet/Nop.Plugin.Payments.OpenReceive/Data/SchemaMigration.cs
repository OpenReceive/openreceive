using FluentMigrator;
using Nop.Data;
using Nop.Data.Migrations;
using Nop.Plugin.Payments.OpenReceive.Services;
using OpenReceive.Storage;

namespace Nop.Plugin.Payments.OpenReceive.Data;

/// <summary>
/// Creates the engine's tables (openreceive_payments, openreceive_meta) when the plugin is
/// installed, through nopCommerce's own migration runner (FluentMigrator; nopCommerce records
/// it in its MigrationVersionInfo table). The statements are the engine's own DDL for the
/// store's dialect, verbatim: the engine owns that schema and serves the same tables every
/// OpenReceive engine creates, so it is not re-described with FluentMigrator's builders.
/// Each statement is idempotent, so a reinstall over kept tables is a no-op.
/// <para>
/// Uninstalling keeps the tables (Down does nothing): they are the record of what was paid,
/// a swap may still need its refund, and a reinstall continues from them.
/// </para>
/// </summary>
[NopMigration("2026-11-28 00:00:00", "Payments.OpenReceive payment tables", MigrationProcessType.Installation)]
public class SchemaMigration : Migration
{
    public override void Up()
    {
        foreach (var statement in Statements(DataSettingsManager.LoadSettings().DataProvider))
        {
            Execute.Sql(statement);
        }
    }

    public override void Down()
    {
        // The payment records stay; see the class summary.
    }

    /// <summary>The engine's DDL for a nopCommerce data provider.</summary>
    public static IReadOnlyList<string> Statements(DataProviderType provider) => PaymentsSchema.Statements(StoreDatabase.DialectFor(provider));
}
