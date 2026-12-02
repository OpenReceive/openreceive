using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Http;
using Microsoft.Data.SqlClient;
using MySqlConnector;
using Nop.Core.Domain.Security;
using Nop.Data;
using Nop.Data.Configuration;
using Nop.Plugin.Payments.OpenReceive.Data;
using Nop.Plugin.Payments.OpenReceive.Services;
using Nop.Services.Security;
using Npgsql;
using OpenReceive.Storage;
using OpenReceive.Testing;

namespace Nop.Plugin.Payments.OpenReceive.Tests;

public sealed class SettingsAndGrantsTests
{
    // Shaped like a real code, with the placeholder secret the shared parse vectors use.
    private const string NwcCode = "nostr+walletconnect://ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff?relay=wss%3A%2F%2Frelay.test.openreceive.local&secret=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    private static EncryptionService Encryption() => new(new SecuritySettings { EncryptionKey = "0123456789abcdef", UseAesEncryptionAlgorithm = true });

    [Fact]
    public void CodesAreReadBackThroughNopCommercesEncryption()
    {
        var encryption = Encryption();
        var settings = new OpenReceivePaymentSettings { NwcUriEncrypted = encryption.EncryptText(NwcCode) };
        Assert.DoesNotContain("secret", settings.NwcUriEncrypted);
        var codes = StoreCodes.Read(settings, cipher => encryption.DecryptText(cipher));
        Assert.True(codes.Configured);
        Assert.Equal(NwcCode, codes.Nwc);
        Assert.Null(codes.LscPrimary);
        Assert.Equal(NwcCode, codes.Environment()["NWC_URI"]);
        // The record's string form, as a log line would show it, never carries a code.
        Assert.DoesNotContain("walletconnect", codes.ToString());
        Assert.Contains("NWC_URI = set", codes.ToString());
        Assert.False(StoreCodes.Read(new OpenReceivePaymentSettings(), _ => throw new InvalidOperationException("nothing to decrypt")).Configured);
    }

    [Fact]
    public void TheFingerprintChangesWithAnyCode()
    {
        var one = new CodeSet(NwcCode, null, null);
        Assert.Equal(one.Fingerprint, new CodeSet(NwcCode, null, null).Fingerprint);
        Assert.NotEqual(one.Fingerprint, new CodeSet(NwcCode, "lightning+swapconnect://x", null).Fingerprint);
        Assert.DoesNotContain("bbbb", one.Fingerprint);
    }

    [Fact]
    public void AMalformedCodeIsRefusedWithoutQuotingIt()
    {
        Assert.Null(StoreCodes.NwcFormatError(NwcCode));
        var bad = "nostr+walletconnect://not-a-pubkey?secret=abcdefabcdef";
        var error = StoreCodes.NwcFormatError(bad)!;
        Assert.StartsWith("This is not a valid NWC code", error);
        Assert.DoesNotContain("abcdefabcdef", error);
        var lsc = StoreCodes.LscFormatError("lightning+swapconnect://provider.example?token=supersecret")!;
        Assert.DoesNotContain("supersecret", lsc);
    }

    [Fact]
    public async Task AReceiveOnlyWalletPassesTheCheck()
    {
        Assert.Null(await StoreCodes.CheckWalletAsync(new FakeWallet()));
    }

    [Fact]
    public async Task AWalletThatCanSpendIsRefused()
    {
        var wallet = new FakeWallet();
        wallet.Methods.Add("pay_invoice");
        var error = await StoreCodes.CheckWalletAsync(wallet);
        Assert.NotNull(error);
        Assert.StartsWith("The wallet check failed:", error);
        Assert.Contains("pay_invoice", error);
    }

    [Fact]
    public void GrantsRoundTripAndKeepTheLatestOrders()
    {
        var grants = new PaymentGrants(new EphemeralDataProtectionProvider());
        var cookie = grants.Add(null, 5);
        cookie = grants.Add(cookie, 9);
        cookie = grants.Add(cookie, 5);
        Assert.Equal(new[] { 9, 5 }, grants.Read(cookie));
        for (var id = 100; id < 130; id++) cookie = grants.Add(cookie, id);
        var kept = grants.Read(cookie);
        Assert.Equal(PaymentGrants.MaxOrders, kept.Count);
        Assert.Equal(129, kept[^1]);
        Assert.DoesNotContain(5, kept);
    }

    [Fact]
    public void ATamperedOrForeignCookieGrantsNothing()
    {
        var grants = new PaymentGrants(new EphemeralDataProtectionProvider());
        var other = new PaymentGrants(new EphemeralDataProtectionProvider());
        var cookie = grants.Add(null, 5);
        Assert.Empty(other.Read(cookie));
        Assert.Empty(grants.Read(cookie[..^2] + "AA"));
        Assert.Empty(grants.Read("5"));
        Assert.Empty(grants.Read(""));
    }

    [Fact]
    public void ARequestCarryingTheCookieIsAllowedItsOrdersOnly()
    {
        var grants = new PaymentGrants(new EphemeralDataProtectionProvider());
        var context = new DefaultHttpContext();
        context.Request.Headers.Cookie = $"{OpenReceiveDefaults.GrantsCookie}={grants.Add(null, 5)}";
        Assert.True(grants.Allows(context, 5));
        Assert.False(grants.Allows(context, 6));
        var response = new DefaultHttpContext();
        grants.Grant(response, 6);
        var setCookie = response.Response.Headers.SetCookie.ToString();
        Assert.Contains(OpenReceiveDefaults.GrantsCookie + "=", setCookie);
        Assert.Contains("httponly", setCookie, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("samesite=lax", setCookie, StringComparison.OrdinalIgnoreCase);
    }

    [Theory]
    [InlineData(DataProviderType.SqlServer, SqlDialect.SqlServer, typeof(SqlConnection))]
    [InlineData(DataProviderType.MySql, SqlDialect.MySql, typeof(MySqlConnection))]
    [InlineData(DataProviderType.PostgreSQL, SqlDialect.Postgres, typeof(NpgsqlConnection))]
    public void TheStoresDataProviderPicksTheEngineDialectAndDriver(DataProviderType provider, SqlDialect dialect, Type connection)
    {
        Assert.Equal(dialect, StoreDatabase.DialectFor(provider));
        using var made = StoreDatabase.ConnectionFor(provider, "");
        Assert.IsType(connection, made);
        Assert.Equal(dialect, SqlDialects.Detect(made));
        Assert.Equal(dialect, StoreDatabase.For(new DataConfig { DataProvider = provider, ConnectionString = "" }).Dialect);
        // The migration runs the engine's own DDL for that dialect, verbatim.
        Assert.Equal(PaymentsSchema.Statements(dialect), SchemaMigration.Statements(provider));
        // A store upgraded from a TEXT-column release widens them on MySQL only.
        Assert.Equal(PaymentsSchema.UpgradeStatements(dialect), MediumTextMigration.Statements(provider));
        Assert.Equal(provider == DataProviderType.MySql ? 2 : 0, MediumTextMigration.Statements(provider).Count);
        Assert.Throws<NotSupportedException>(() => StoreDatabase.DialectFor(DataProviderType.Unknown));
    }
}
