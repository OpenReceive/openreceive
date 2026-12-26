using BTCPayServer.Plugins.OpenReceive.Controllers;
using BTCPayServer.Plugins.OpenReceive.Swaps;
using BTCPayServer.Plugins.OpenReceive.Tests.Swaps;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Abstractions;
using Microsoft.AspNetCore.Mvc.Filters;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using NBitcoin;

namespace BTCPayServer.Plugins.OpenReceive.Tests;

/// <summary>
/// BTCPay disables a plugin for the whole server when a web request ends in its exception.
/// On 2026-12-23 one checkout page with a Lightning invoice the server could not read did
/// that: <c>System.FormatException: bech chars are out of range</c>, then "disabling it and
/// restarting".
/// </summary>
public sealed class CrashGuardTests
{
    private sealed class OneLoggerFactory(ILogger logger) : ILoggerFactory
    {
        public ILogger CreateLogger(string categoryName) => logger;
        public void AddProvider(ILoggerProvider provider) { }
        public void Dispose() { }
    }

    private static (DefaultHttpContext Http, RecordingLogger<object> Log) Request()
    {
        var log = new RecordingLogger<object>();
        var services = new ServiceCollection().AddSingleton<ILoggerFactory>(new OneLoggerFactory(log)).BuildServiceProvider();
        return (new DefaultHttpContext { RequestServices = services }, log);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("not an invoice")]
    [InlineData("lnbc106230000p14f0d903254eb234eb87ede3bb48d906103cfd9625c17583ba7a97074cb7d0d4ftestkit")]
    public void An_invoice_nobody_can_read_offers_no_swaps_and_does_not_throw(string? destination)
    {
        Assert.Equal((null, null, 0L), BtcPayInvoiceSource.ReadLightningInvoice(destination, Network.Main));
    }

    [Fact]
    public void An_invoice_from_another_network_is_not_readable_and_a_real_one_is()
    {
        // BOLT11's own example: 2500 uBTC, "1 cup coffee".
        const string coffee = "lnbc2500u1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpu9qrsgquk0rl77nj30yxdy8j9vdx85fkpmdla2087ne0xh8nhedh8w27kyke0lp53ut353s06fv3qfegext0eh0ymjpf39tuven09sam30g4vgpfna3rh";
        Assert.Equal((null, null, 0L), BtcPayInvoiceSource.ReadLightningInvoice(coffee, Network.RegTest));
        Assert.Equal((coffee, "0001020304050607080900010203040506070809000102030405060708090102", 250_000_000L),
            BtcPayInvoiceSource.ReadLightningInvoice(coffee, Network.Main));
    }

    [Fact]
    public async Task A_failing_read_is_logged_and_leaves_the_page_without_our_part()
    {
        var (http, log) = Request();

        Assert.Null(await CrashGuard.TryAsync<string>(http, "checkout", () => throw new FormatException("bech chars are out of range")));
        Assert.Null(await CrashGuard.TryAsync<string>(http, "checkout", async () => { await Task.Yield(); throw new TaskCanceledException("a timeout of our own"); }));
        Assert.Equal("fine", await CrashGuard.TryAsync<string>(http, "checkout", () => Task.FromResult<string?>("fine")));

        Assert.Equal(2, log.Entries.Count);
        Assert.All(log.Entries, entry => Assert.Equal(LogLevel.Error, entry.Level));
        Assert.Contains("bech chars are out of range", log.Entries[0].Line);
    }

    [Fact]
    public async Task A_visitor_who_left_is_not_an_error()
    {
        var (http, log) = Request();
        http.RequestAborted = new CancellationToken(canceled: true);

        Assert.Null(await CrashGuard.TryAsync<string>(http, "checkout", () => throw new OperationCanceledException()));
        Assert.Empty(log.Entries);
    }

    [Theory]
    [InlineData("application/json", "application/json; charset=utf-8")]
    [InlineData("text/html,application/xhtml+xml", "text/plain; charset=utf-8")]
    public void An_action_that_throws_answers_503_and_the_log_keeps_no_secret(string accept, string contentType)
    {
        var (http, log) = Request();
        http.Request.Headers.Accept = accept;
        var context = new ExceptionContext(new ActionContext(http, new RouteData(), new ActionDescriptor()), [])
        {
            Exception = new InvalidOperationException("no database for nostr+walletconnect://abc?relay=wss://r&secret=0123"),
        };

        new CrashGuardAttribute().OnException(context);

        Assert.True(context.ExceptionHandled);
        var result = Assert.IsType<ContentResult>(context.Result);
        Assert.Equal((503, contentType), (result.StatusCode, result.ContentType));
        Assert.DoesNotContain("database", result.Content);
        Assert.DoesNotContain("0123", Assert.Single(log.Entries).Line);
    }

    [Fact]
    public void Every_controller_of_the_plugin_is_guarded()
    {
        var controllers = typeof(OpenReceiveSwapApiController).Assembly.GetTypes()
            .Where(type => typeof(ControllerBase).IsAssignableFrom(type) && !type.IsAbstract).ToArray();

        Assert.Equal(4, controllers.Length);
        Assert.All(controllers, type => Assert.True(type.IsDefined(typeof(CrashGuardAttribute), false), type.Name));
    }
}
