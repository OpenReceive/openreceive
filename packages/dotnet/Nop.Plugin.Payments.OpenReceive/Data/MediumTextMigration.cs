using FluentMigrator;
using Nop.Data;
using Nop.Data.Migrations;
using Nop.Plugin.Payments.OpenReceive.Services;
using OpenReceive.Storage;

namespace Nop.Plugin.Payments.OpenReceive.Data;

/// <summary>
/// Widens the tables a 0.6.7 or older plugin created on MySQL: openreceive_meta.value and the
/// payment rows' checkout_data and swap_data were TEXT (64 KiB), which a reconcile checkpoint
/// (up to 128 KiB) outgrows under strict mode. nopCommerce runs this update migration when the
/// plugin's version changes; a fresh install creates MEDIUMTEXT columns and marks it applied.
/// Other databases need nothing.
/// </summary>
[NopMigration("2026-12-02 00:00:00", "Payments.OpenReceive MEDIUMTEXT columns on MySQL", MigrationProcessType.Update)]
public class MediumTextMigration : Migration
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
        // Narrowing could cut stored rows; the wider columns stay.
    }

    /// <summary>The engine's upgrade DDL for a nopCommerce data provider (empty unless MySQL).</summary>
    public static IReadOnlyList<string> Statements(DataProviderType provider) => PaymentsSchema.UpgradeStatements(StoreDatabase.DialectFor(provider));
}
