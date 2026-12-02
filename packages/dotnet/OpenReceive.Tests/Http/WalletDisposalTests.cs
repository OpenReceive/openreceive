using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using NNostr.Client;
using OpenReceive.AspNetCore;
using OpenReceive.Rates;
using OpenReceive.Server;
using OpenReceive.Testing;
using OpenReceive.Wallet;

namespace OpenReceive.Tests.Http;

/// <summary>The wallet client's relay sockets close with their owner: the client, the service, the engine and the DI singleton.</summary>
public sealed class WalletDisposalTests
{
    private sealed class Counting : IDisposable
    {
        public int Disposed;

        public void Dispose() => Interlocked.Increment(ref Disposed);
    }

    /// <summary>FakeWallet with a disposal count.</summary>
    private sealed class DisposableWallet : IReceiveNwcClient, IAsyncDisposable
    {
        private readonly FakeWallet _inner = new();
        public int Disposed;

        public Task<JsonObject> PreflightAsync(CancellationToken cancellationToken = default) => _inner.PreflightAsync(cancellationToken);
        public Task<JsonNode?> MakeInvoiceAsync(JsonObject parameters, CancellationToken cancellationToken = default) => _inner.MakeInvoiceAsync(parameters, cancellationToken);
        public Task<JsonNode?> ListTransactionsAsync(JsonObject parameters, CancellationToken cancellationToken = default) => _inner.ListTransactionsAsync(parameters, cancellationToken);
        public Task SubscribeNotificationsAsync(Func<JsonObject, Task> handler, CancellationToken cancellationToken = default) => _inner.SubscribeNotificationsAsync(handler, cancellationToken);

        public ValueTask DisposeAsync()
        {
            Interlocked.Increment(ref Disposed);
            return ValueTask.CompletedTask;
        }
    }

    public sealed class NoHost : IOpenReceiveHost
    {
        public Task<bool> AuthorizeAsync(AuthorizeContext context, CancellationToken cancellationToken) => Task.FromResult(true);
        public Task<OpenReceivePrice?> AmountForAsync(string reference, CancellationToken cancellationToken) => Task.FromResult<OpenReceivePrice?>(null);
        public Task OnPaidAsync(PaymentSettlement settlement, CancellationToken cancellationToken) => Task.CompletedTask;
    }

    [Fact]
    public async Task AClientDisposesTheRelayPoolItOpenedOnceAndNeverAPoolItWasHanded()
    {
        var relay = new FakeRelayWallet();
        var pool = new Counting();
        var client = new NwcReceiveClient(relay.Uri, new NwcRelayTransport((_, _) => throw new InvalidOperationException("unused"), relay.Uri, Microsoft.Extensions.Logging.Abstractions.NullLogger.Instance), pool);
        await client.DisposeAsync();
        await client.DisposeAsync();
        Assert.Equal(1, pool.Disposed);

        await using (var own = NwcReceiveClient.Connect(relay.Uri.Raw)) Assert.True(own.OwnsRelayPool);
        using var shared = new NostrClientPool();
        await using (var borrowed = NwcReceiveClient.Connect(relay.Uri.Raw, pool: shared)) Assert.False(borrowed.OwnsRelayPool);
    }

    [Fact]
    public async Task DisposingTheServiceOrTheEngineDisposesTheWalletClient()
    {
        var wallet = new DisposableWallet();
        var service = await Service.CreateAsync(wallet, new ServiceOptions { DisablePrices = true, SwapProviders = Array.Empty<ISwapProvider>(), Environment = new Dictionary<string, string?>() });
        await using var db = await TestDb.CreateAsync("sqlite");
        var engine = new global::OpenReceive.Server.Engine(new NoHost(), db.Repository(), service);
        await engine.DisposeAsync();
        await service.DisposeAsync();
        Assert.Equal(1, wallet.Disposed);
    }

    [Fact]
    public async Task TheDiSingletonDisposesTheEngineAtShutdown()
    {
        await using var db = await TestDb.CreateAsync("sqlite");
        var wallet = new DisposableWallet();
        var builder = WebApplication.CreateSlimBuilder();
        builder.WebHost.UseTestServer();
        builder.Logging.ClearProviders();
        builder.Services.AddOpenReceive<NoHost>(options =>
        {
            options.UseDatabase(db.Database);
            options.WalletClient = _ => wallet;
            options.SwapProviders = Array.Empty<ISwapProvider>();
            options.PriceProvider = new StaticPriceProvider();
        });
        var app = builder.Build();
        await app.StartAsync();
        await app.Services.GetRequiredService<OpenReceiveRuntime>().GetEngineAsync();
        Assert.Equal(0, wallet.Disposed);
        await app.StopAsync();
        await app.DisposeAsync();
        Assert.Equal(1, wallet.Disposed);
    }
}
