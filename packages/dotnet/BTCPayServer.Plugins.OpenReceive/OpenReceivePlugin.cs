using System;
using System.Net.Http;
using BTCPayServer.Abstractions.Contracts;
using BTCPayServer.Abstractions.Extensions;
using BTCPayServer.Abstractions.Models;
using BTCPayServer.Abstractions.Services;
using BTCPayServer.Lightning;
using BTCPayServer.Plugins.OpenReceive.Data;
using BTCPayServer.Plugins.OpenReceive.Nwc;
using BTCPayServer.Plugins.OpenReceive.Settings;
using BTCPayServer.Plugins.OpenReceive.Swaps;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using NNostr.Client;

namespace BTCPayServer.Plugins.OpenReceive;

/// <summary>
/// OpenReceive for BTCPay Server: a receive-only NWC Lightning backend
/// (<c>type=openreceive;nwc=…</c>), an optional swap rail (USDT/USDC/ETH/SOL through a
/// Lightning Swap Connect provider, settling into the same wallet), and a guided setup
/// page with a doctor.
/// </summary>
public class OpenReceivePlugin : BaseBTCPayServerPlugin
{
    public override IBTCPayServerPlugin.PluginDependency[] Dependencies { get; } =
    {
        new() { Identifier = nameof(BTCPayServer), Condition = ">=2.4.4" },
    };

    public override void Execute(IServiceCollection services)
    {
        // Lightning backend. NostrClientPool is TryAdd so the Nostr plugin and this one share relay sockets.
        services.TryAddSingleton<NostrClientPool>();
        services.AddSingleton<IInvoiceStore, EfInvoiceStore>();
        services.AddSingleton<NwcConnectionRegistry>();
        services.AddSingleton<NwcConnectionStringHandler>();
        services.AddSingleton<ILightningConnectionStringHandler>(provider => provider.GetRequiredService<NwcConnectionStringHandler>());

        // Settings and swaps.
        services.AddSingleton<OpenReceiveSettingsService>();
        services.AddSingleton<ISwapSettingsSource>(provider => provider.GetRequiredService<OpenReceiveSettingsService>());
        services.AddSingleton<BtcPayInvoiceSource>();
        services.AddSingleton<ISwapInvoiceSource>(provider => provider.GetRequiredService<BtcPayInvoiceSource>());
        // No redirects: LocalEndpointErrorAsync checks the host in the LSC code, and a followed
        // redirect would take the request, its key and its signature to a host nobody checked.
        services.AddHttpClient(SwapProviderPool.HttpClientName, client => client.Timeout = TimeSpan.FromSeconds(30))
            .ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { AllowAutoRedirect = false });
        services.AddSingleton<SwapProviderPool>();
        services.AddSingleton<ISwapStore, EfSwapStore>();
        services.AddSingleton<SwapService>();
        services.AddScheduledTask<SwapPoller>(TimeSpan.FromSeconds(5));
        services.AddScheduledTask<HistoricalInvoiceRecovery>(TimeSpan.FromSeconds(5));
        services.AddSingleton<SwapInvoiceEventsService>();
        services.AddHostedService(provider => provider.GetRequiredService<SwapInvoiceEventsService>());

        // The plugin's own tables inside BTCPay's database, migrated by BTCPay at startup —
        // as a startup task, i.e. before the poller and the event listener above start.
        services.AddSingleton<OpenReceiveDbContextFactory>();
        services.AddDbContext<OpenReceivePluginDbContext>((provider, options) =>
        {
            var factory = provider.GetRequiredService<OpenReceiveDbContextFactory>();
            factory.ConfigureBuilder(options);
        });
        services.AddStartupTask<PluginMigrationRunner>();

        // UI.
        services.AddUIExtension("store-integrations-nav", "OpenReceive/Nav");
        services.AddUIExtension("store-wallets-nav", "OpenReceive/WalletsNav");
        services.AddUIExtension("ln-payment-method-setup-tab", "OpenReceive/LNPaymentMethodSetupTab");
        services.AddUIExtension("dashboard-setup-guide-wallet", "OpenReceive/DashboardSetupGuide");
        services.AddUIExtension("checkout-payment-method", "OpenReceive/CheckoutPaymentMethodExtension");
        services.AddUIExtension("checkout-payment", "OpenReceive/CheckoutPaymentExtension");
        services.AddUIExtension("store-invoices-payments", "OpenReceive/InvoiceSwapPayments");

        base.Execute(services);
    }
}
