using System.ComponentModel.DataAnnotations;
using System.Text.Json.Nodes;
using BTCPayServer.Lightning;
using BTCPayServer.Payments;
using BTCPayServer.Plugins.OpenReceive.Data;
using BTCPayServer.Plugins.OpenReceive.Nwc;
using BTCPayServer.Plugins.OpenReceive.Tests.Fakes;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Logging;
using NBitcoin;
using OpenReceive.TestkitNwc;

namespace BTCPayServer.Plugins.OpenReceive.Tests.Nwc;

/// <summary>
/// The receive-only NWC Lightning backend, driven the way BTCPay drives it, over the
/// testkit wallet with real NIP-47 events (no relay). Every wallet answer here went
/// through the same sign / encrypt / decrypt path the relay transport uses.
/// </summary>
public sealed class ReceiveOnlyNwcClientTests
{
    private static readonly TimeSpan WaitBound = TimeSpan.FromSeconds(20);

    /// <summary>
    /// One wallet + one client sharing a real-time clock (the poll cadence must advance on
    /// its own; the memo's cadence rules are pinned by ScanMemoTests with a fake clock).
    /// </summary>
    private sealed class Harness : IAsyncDisposable
    {
        public readonly InMemoryWalletBackend Backend;
        public readonly TestkitWalletService Service;
        public readonly TestkitNwcTransport Transport;
        public readonly NwcConnectionState State;
        public readonly ReceiveOnlyNwcClient Client;
        /// <summary>The plugin's table: it outlives a <see cref="Restart"/>.</summary>
        public readonly InMemoryInvoiceStore Invoices = new();

        public Harness(TestkitWalletOptions? options = null, string walletNetwork = "regtest", bool allowSpend = false, Network? btcpayNetwork = null)
        {
            Backend = new InMemoryWalletBackend(walletNetwork) { Clock = Now };
            Service = new TestkitWalletService(Backend, options ?? new TestkitWalletOptions(), clock: Now);
            Transport = new TestkitNwcTransport(Service);
            var uri = NwcUri.Parse(Service.NwcUri(new Uri("wss://relay.test")));
            State = new NwcConnectionState(uri, allowSpend, Transport, Invoices, Now, NullLogger.Instance);
            Client = new ReceiveOnlyNwcClient(State, btcpayNetwork ?? Network.RegTest, NullLogger.Instance);
        }

        public string Secret => Service.ConnectionSecretHex;

        /// <summary>Added to every clock the wallet, the service and the memo share: "a day later" without waiting.</summary>
        public long ClockOffsetSeconds;

        public long Now() => DateTimeOffset.UtcNow.ToUnixTimeSeconds() + ClockOffsetSeconds;

        /// <summary>BTCPay restarts: a fresh state for the same connection, nothing in memory, the same database.</summary>
        public (NwcConnectionState State, ReceiveOnlyNwcClient Client) Restart()
        {
            var state = new NwcConnectionState(State.Uri, State.AllowSpendCapableWallet, Transport, Invoices, Now, NullLogger.Instance);
            return (state, new ReceiveOnlyNwcClient(state, Network.RegTest, NullLogger.Instance));
        }

        public Task<LightningInvoice> Mint(long sats = 1_000, string description = "desc", int minutes = 10) =>
            Client.CreateInvoice(LightMoney.Satoshis(sats), description, TimeSpan.FromMinutes(minutes), CancellationToken.None);

        public void AssertNoSecret(string? text)
        {
            if (text is null) return;
            Assert.DoesNotContain(Secret, text, StringComparison.OrdinalIgnoreCase);
        }

        public ValueTask DisposeAsync() => Transport.DisposeAsync();
    }

    private static CancellationToken Bounded() => new CancellationTokenSource(WaitBound).Token;

    // ---- Validate / preflight ----

    [Fact]
    public async Task Validate_succeeds_and_records_the_wallets_capabilities()
    {
        await using var h = new Harness();

        Assert.Equal(ValidationResult.Success, await h.Client.Validate());

        var capabilities = h.State.Capabilities;
        Assert.NotNull(capabilities);
        Assert.Contains("make_invoice", capabilities.Methods);
        Assert.Contains("list_transactions", capabilities.Methods);
        Assert.Contains("get_balance", capabilities.Methods);
        Assert.Equal("nip44_v2", capabilities.Encryption);
        Assert.Contains("payment_received", capabilities.Notifications);
        Assert.Equal("regtest", capabilities.Network);
        Assert.True(capabilities.ReceiveCheckoutReady);
        Assert.False(capabilities.SpendCapabilityAdvertised);
        Assert.Equal(h.Service.WalletPubKeyHex, capabilities.WalletPubkey);
        Assert.Equal(1, h.Transport.Count("get_info"));
        Assert.Equal("nip44_v2", h.Service.LastUsedScheme);
        Assert.True(h.State.LookupInvoiceGranted);

        var report = await h.Client.PreflightAsync(CancellationToken.None);
        Assert.True(report.Ok);
        Assert.Null(report.Warning);
        Assert.NotNull(report.RelayRoundTrip);
    }

    // ---- the relay is not trusted: only an event the wallet signed for this request is read ----

    private static string GetInfoReply(params string[] methods) => new JsonObject
    {
        ["result_type"] = "get_info",
        ["result"] = new JsonObject { ["methods"] = new JsonArray(methods.Select(m => (JsonNode?)m).ToArray()) },
    }.ToJsonString();

    /// <summary>The plugin's client over the production relay transport and a scripted relay.</summary>
    private static (NwcConnectionState State, ReceiveOnlyNwcClient Client) Over(global::OpenReceive.Tests.FakeRelayWallet relay, TimeSpan? requestTimeout = null)
    {
        var state = new NwcConnectionState(relay.Uri, false, relay.Transport(requestTimeout), new InMemoryInvoiceStore(), () => DateTimeOffset.UtcNow.ToUnixTimeSeconds(), NullLogger.Instance);
        return (state, new ReceiveOnlyNwcClient(state, Network.RegTest, NullLogger.Instance));
    }

    [Theory]
    [InlineData(global::OpenReceive.Tests.FakeRelayWallet.Forgery.SignedByAnotherKey)]
    [InlineData(global::OpenReceive.Tests.FakeRelayWallet.Forgery.IdDoesNotMatchContent)]
    [InlineData(global::OpenReceive.Tests.FakeRelayWallet.Forgery.AnswersAnotherRequest)]
    public async Task A_reply_the_wallet_did_not_sign_for_this_request_is_not_read(global::OpenReceive.Tests.FakeRelayWallet.Forgery forgery)
    {
        // The forged event says the code can spend; the wallet's own reply, which follows it, says it cannot.
        var relay = new global::OpenReceive.Tests.FakeRelayWallet
        {
            ForgedReplyFirst = forgery,
            ForgedReply = _ => GetInfoReply("make_invoice", "list_transactions", "get_info", "pay_invoice"),
        };
        relay.Reply = (_, _) => GetInfoReply("make_invoice", "list_transactions", "get_info");

        var (state, client) = Over(relay);
        await using (state.Transport as IAsyncDisposable)
        {
            var report = await client.PreflightAsync(CancellationToken.None);
            Assert.True(report.Ok, report.Message);
            Assert.DoesNotContain("pay_invoice", state.Capabilities!.Methods);
            Assert.False(state.Capabilities.SpendCapabilityAdvertised);
        }

        // With nothing else to read, the forged event is still not an answer.
        relay.WithholdTheWalletsReply = true;
        var (unanswered, waiting) = Over(relay, TimeSpan.FromMilliseconds(400));
        await using (unanswered.Transport as IAsyncDisposable)
        {
            var report = await waiting.PreflightAsync(CancellationToken.None);
            Assert.False(report.Ok);
            Assert.Equal("relay_unreachable", report.Code);
            Assert.Null(unanswered.Capabilities);
        }
    }

    [Fact]
    public async Task An_info_event_that_names_the_wallet_but_is_not_signed_by_it_is_not_the_wallets()
    {
        // A newer info event with the wallet's pubkey as its author, signed by another key,
        // naming NIP-04 only and pay_invoice. The wallet's own names NIP-44 and no spending.
        var relay = new global::OpenReceive.Tests.FakeRelayWallet { RelayServesAnInfoEventForgedInTheWalletsName = true };
        var (state, client) = Over(relay);
        await using (state.Transport as IAsyncDisposable)
        {
            var report = await client.PreflightAsync(CancellationToken.None);
            Assert.True(report.Ok, report.Message);
            Assert.Equal("nip44_v2", state.Capabilities!.Encryption);
            Assert.DoesNotContain("pay_invoice", state.Capabilities.Methods);
        }
    }

    [Fact]
    public async Task Validate_negotiates_nip04_when_that_is_all_the_wallet_speaks()
    {
        await using var h = new Harness(new TestkitWalletOptions { EncryptionSchemes = ["nip04"] });

        Assert.Equal(ValidationResult.Success, await h.Client.Validate());
        Assert.Equal("nip04", h.State.Capabilities!.Encryption);
        Assert.Equal("nip04", h.Service.LastUsedScheme);

        // The whole receive path still works over the fallback scheme.
        var invoice = await h.Mint();
        Assert.Equal(LightningInvoiceStatus.Unpaid, (await h.Client.GetInvoice(invoice.Id)).Status);
    }

    [Fact]
    public async Task Validate_refuses_a_spend_capable_wallet_unless_the_override_is_set()
    {
        await using var refused = new Harness(new TestkitWalletOptions { ExtraGrantedMethods = ["pay_invoice"] });
        var result = await refused.Client.Validate();
        Assert.NotNull(result);
        Assert.NotNull(result.ErrorMessage);
        Assert.Contains("pay_invoice", result.ErrorMessage);
        Assert.Contains(NwcUri.CodeHelpUrl, result.ErrorMessage);
        Assert.Contains(";allow-spend=true", result.ErrorMessage);
        refused.AssertNoSecret(result.ErrorMessage);

        var report = await refused.Client.PreflightAsync(CancellationToken.None);
        Assert.False(report.Ok);
        Assert.Equal("spend_capability_advertised", report.Code);
        Assert.Equal(["pay_invoice"], report.Summary!.SpendMethods);
        refused.AssertNoSecret(report.Message);

        await using var allowed = new Harness(new TestkitWalletOptions { ExtraGrantedMethods = ["pay_invoice"] }, allowSpend: true);
        Assert.Equal(ValidationResult.Success, await allowed.Client.Validate());
        var warned = await allowed.Client.PreflightAsync(CancellationToken.None);
        Assert.True(warned.Ok);
        Assert.Contains("NOT receive-only", warned.Warning);
        allowed.AssertNoSecret(warned.Warning);
        Assert.Equal(0, allowed.Transport.Count("pay_invoice"));
    }

    [Fact]
    public async Task Validate_refuses_a_wallet_on_another_network()
    {
        await using var h = new Harness(walletNetwork: "mainnet", btcpayNetwork: Network.RegTest);

        var result = await h.Client.Validate();
        Assert.NotNull(result);
        Assert.Contains("mainnet", result.ErrorMessage);
        Assert.Contains("regtest", result.ErrorMessage);
        h.AssertNoSecret(result.ErrorMessage);

        var report = await h.Client.PreflightAsync(CancellationToken.None);
        Assert.Equal("network_mismatch", report.Code);
        Assert.Equal("mainnet", report.Summary!.Network);
    }

    [Fact]
    public async Task Validate_refuses_a_wallet_missing_a_required_receive_method()
    {
        await using var h = new Harness(new TestkitWalletOptions { Methods = ["get_info", "make_invoice", "get_balance"] });

        var report = await h.Client.PreflightAsync(CancellationToken.None);
        Assert.False(report.Ok);
        Assert.Equal("missing_required_method", report.Code);
        Assert.Contains("list_transactions", report.Message);
        h.AssertNoSecret(report.Message);
    }

    // ---- CreateInvoice ----

    [Fact]
    public async Task CreateInvoice_mints_through_the_wallet_and_seeds_the_memo()
    {
        await using var h = new Harness();
        var before = h.Now();

        var invoice = await h.Mint(sats: 1_000, description: "desc", minutes: 10);

        Assert.Equal(64, invoice.Id.Length);
        Assert.Matches("^[0-9a-f]{64}$", invoice.Id);
        Assert.Equal(invoice.Id, invoice.PaymentHash);
        Assert.Equal(LightningInvoiceStatus.Unpaid, invoice.Status);
        Assert.False(string.IsNullOrEmpty(invoice.BOLT11));
        Assert.StartsWith("lnbcrt", invoice.BOLT11);
        Assert.Equal(LightMoney.Satoshis(1_000), invoice.Amount);
        Assert.Null(invoice.AmountReceived);
        Assert.Null(invoice.PaidAt);
        Assert.InRange(invoice.ExpiresAt.ToUnixTimeSeconds(), before + 600, h.Now() + 600);

        var row = h.State.Memo.Lookup(invoice.Id);
        Assert.NotNull(row);
        Assert.Equal("pending", row.TransactionState);
        Assert.Equal(1_000_000, row.AmountMsats);
        Assert.Equal(TimeSpan.FromSeconds(3), h.State.Memo.CurrentInterval);
        Assert.Equal(1, h.Transport.Count("make_invoice"));

        var stored = await h.Backend.LookupAsync(invoice.Id, null, CancellationToken.None);
        Assert.NotNull(stored);
        Assert.Equal("desc", stored.Description);
        Assert.Null(stored.DescriptionHash);
        Assert.Equal(1_000_000, stored.AmountMsats);
    }

    [Fact]
    public async Task CreateInvoice_rejects_top_up_and_dust_amounts_before_the_wallet()
    {
        await using var h = new Harness();

        var topUp = await Assert.ThrowsAsync<PaymentMethodUnavailableException>(() =>
            h.Client.CreateInvoice(LightMoney.Zero, "top-up", TimeSpan.FromMinutes(10)));
        Assert.Contains("top-up", topUp.Message);
        h.AssertNoSecret(topUp.Message);

        var dust = await Assert.ThrowsAsync<PaymentMethodUnavailableException>(() =>
            h.Client.CreateInvoice(LightMoney.MilliSatoshis(999), "dust", TimeSpan.FromMinutes(10)));
        Assert.Contains("cannot mint", dust.Message);
        h.AssertNoSecret(dust.Message);

        Assert.Equal(0, h.Transport.Count("make_invoice"));
    }

    [Fact]
    public async Task CreateInvoice_sends_only_the_description_hash_when_asked()
    {
        await using var h = new Harness();
        // BTCPay's params derive DescriptionHash = sha256(Description) when DescriptionHashOnly is set.
        var descriptionHash = Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes("hidden description")));

        var invoice = await h.Client.CreateInvoice(
            new CreateInvoiceParams(LightMoney.Satoshis(2_000), "hidden description", TimeSpan.FromMinutes(10)) { DescriptionHashOnly = true });

        var stored = await h.Backend.LookupAsync(invoice.Id, null, CancellationToken.None);
        Assert.NotNull(stored);
        Assert.Equal(descriptionHash, stored.DescriptionHash);
        Assert.Null(stored.Description);
        Assert.Equal(descriptionHash, h.State.Memo.Lookup(invoice.Id)!.DescriptionHash);
    }

    [Fact]
    public async Task CreateInvoice_refuses_a_wallet_expiry_outside_the_tolerance()
    {
        await using var h = new Harness(new TestkitWalletOptions { ExpirySecondsDelta = 120 });

        var error = await Assert.ThrowsAsync<PaymentMethodUnavailableException>(() => h.Mint());
        Assert.Contains("±60 s", error.Message);
        h.AssertNoSecret(error.Message);
        Assert.Equal(1, h.Transport.Count("make_invoice"));

        // Inside the tolerance the wallet's own expiry is kept.
        await using var close = new Harness(new TestkitWalletOptions { ExpirySecondsDelta = 30 });
        var invoice = await close.Mint(minutes: 10);
        Assert.Equal(close.Now() + 600 + 30, invoice.ExpiresAt.ToUnixTimeSeconds());
    }

    [Fact]
    public async Task CreateInvoice_refuses_an_invoice_for_another_amount()
    {
        await using var h = new Harness();
        h.Transport.Intercept = (method, result) =>
        {
            if (method == "make_invoice") result["amount"] = result["amount"]!.GetValue<long>() - 1_000;
            return result;
        };

        var error = await Assert.ThrowsAsync<PaymentMethodUnavailableException>(() => h.Mint());
        Assert.Contains("instead of the requested", error.Message);
        h.AssertNoSecret(error.Message);
        Assert.Equal(1, h.Transport.Count("make_invoice"));
    }

    [Fact]
    public async Task CreateInvoice_surfaces_a_wallet_refusal_as_unavailable()
    {
        await using var h = new Harness();
        h.Transport.Intercept = (method, result) => method == "make_invoice" ? throw new NwcRequestException(method, "RESTRICTED", "no more invoices today") : result;

        var error = await Assert.ThrowsAsync<PaymentMethodUnavailableException>(() => h.Mint());
        Assert.Contains("RESTRICTED", error.Message);
        Assert.Contains("no more invoices today", error.Message);
        h.AssertNoSecret(error.Message);
    }

    // ---- GetInvoice ----

    [Fact]
    public async Task GetInvoice_reads_the_memo_with_at_most_one_walk_and_reports_settlement()
    {
        await using var h = new Harness();
        await h.Client.Validate();
        var invoice = await h.Mint(sats: 1_000);

        var pending = await h.Client.GetInvoice(invoice.Id);
        Assert.Equal(LightningInvoiceStatus.Unpaid, pending.Status);
        Assert.Equal(invoice.Id, pending.Id);
        Assert.Equal(invoice.BOLT11, pending.BOLT11);
        Assert.InRange(h.Transport.Count("list_transactions"), 0, 2); // at most one walk (settled + unpaid views)
        Assert.Equal(0, h.Transport.Count("lookup_invoice")); // the memo already knew the row

        await h.Backend.SettleAsync(invoice.Id);
        await h.State.Memo.RefreshAsync(force: true, CancellationToken.None);

        var paid = await h.Client.GetInvoice(new uint256(invoice.Id));
        Assert.Equal(LightningInvoiceStatus.Paid, paid.Status);
        Assert.Equal(LightMoney.Satoshis(1_000), paid.AmountReceived);
        Assert.Equal(LightMoney.Satoshis(1_000), paid.Amount);
        Assert.NotNull(paid.PaidAt);
        Assert.InRange(paid.PaidAt!.Value.ToUnixTimeSeconds(), h.Now() - 5, h.Now() + 1);
        Assert.NotNull(paid.Preimage);
        Assert.Equal(invoice.Id, paid.PaymentHash);
    }

    [Fact]
    public async Task GetInvoice_for_an_unknown_hash_is_Unpaid_never_null_or_Expired()
    {
        await using var withLookup = new Harness();
        await withLookup.Client.Validate(); // lookup_invoice granted: the fast path answers NOT_FOUND
        var unknown = new string('7', 64);

        var invoice = await withLookup.Client.GetInvoice(unknown);
        Assert.NotNull(invoice);
        Assert.Equal(LightningInvoiceStatus.Unpaid, invoice.Status);
        Assert.Equal(unknown, invoice.Id);
        Assert.Equal(unknown, invoice.PaymentHash);
        Assert.Equal(1, withLookup.Transport.Count("lookup_invoice"));

        await using var withoutLookup = new Harness(new TestkitWalletOptions { Methods = ["get_info", "make_invoice", "list_transactions"] });
        await withoutLookup.Client.Validate();
        Assert.False(withoutLookup.State.LookupInvoiceGranted);
        var walked = await withoutLookup.Client.GetInvoice(unknown.ToUpperInvariant());
        Assert.Equal(LightningInvoiceStatus.Unpaid, walked.Status);
        Assert.Equal(unknown, walked.Id);
        Assert.Equal(0, withoutLookup.Transport.Count("lookup_invoice"));
        // One targeted walk for a hash of unknown age: the window (two views), then the one
        // unbounded walk (two views) a hash gets when lookup_invoice is unavailable.
        Assert.Equal(4, withoutLookup.Transport.Count("list_transactions"));
        // Both walks were complete and empty: the hash is provably not this wallet's, so it
        // leaves the watch set (BTCPay asks again if it re-listens). The answer stays Unpaid.
        Assert.False(withoutLookup.State.Memo.IsWatched(unknown));
    }

    [Fact]
    public async Task GetInvoice_is_Expired_only_when_the_wallet_says_so()
    {
        await using var h = new Harness();
        var invoice = await h.Mint(minutes: 10);
        await h.State.Memo.RefreshAsync(force: true, CancellationToken.None);
        Assert.Equal(LightningInvoiceStatus.Unpaid, (await h.Client.GetInvoice(invoice.Id)).Status);

        await h.Backend.ExpireAsync(invoice.Id);
        await h.State.Memo.RefreshAsync(force: true, CancellationToken.None);

        var expired = await h.Client.GetInvoice(invoice.Id);
        Assert.Equal(LightningInvoiceStatus.Expired, expired.Status);
        Assert.Null(expired.PaidAt);
    }

    [Fact]
    public async Task ListInvoices_walks_the_window_and_filters_pending()
    {
        await using var h = new Harness();
        var a = await h.Mint(sats: 1_000);
        var b = await h.Mint(sats: 2_000);
        await h.Backend.SettleAsync(b.Id);

        var settled = await h.Client.ListInvoices();
        Assert.Equal([b.Id], settled.Select(i => i.Id));
        Assert.Equal(LightningInvoiceStatus.Paid, settled[0].Status);

        var pending = await h.Client.ListInvoices(new ListInvoicesParams { PendingOnly = true });
        Assert.Equal([a.Id], pending.Select(i => i.Id));
    }

    // ---- Listen: notifications ----

    [Fact]
    public async Task Listen_settles_directly_from_a_full_payment_received_payload()
    {
        await using var h = new Harness();
        await h.Client.Validate();
        var invoice = await h.Mint(sats: 1_000);

        using var listener = await h.Client.Listen(Bounded());
        Assert.IsType<NwcNotificationListener>(listener);
        var walksBefore = h.Transport.Count("list_transactions");
        var lookupsBefore = h.Transport.Count("lookup_invoice");

        var waiting = listener.WaitInvoice(Bounded());
        await h.Backend.SettleAsync(invoice.Id);
        var paid = await waiting.WaitAsync(WaitBound);

        Assert.Equal(LightningInvoiceStatus.Paid, paid.Status);
        Assert.Equal(invoice.Id, paid.Id);
        Assert.Equal(invoice.Id, paid.PaymentHash);
        Assert.Equal(LightMoney.Satoshis(1_000), paid.AmountReceived);
        Assert.NotNull(paid.PaidAt);
        Assert.NotNull(paid.Preimage);
        // Authenticated wallet data with finality and an amount: no redundant wallet scan.
        Assert.Equal(walksBefore, h.Transport.Count("list_transactions"));
        Assert.Equal(lookupsBefore, h.Transport.Count("lookup_invoice"));
        Assert.True(Settlement.IsSettled(h.State.Memo.Lookup(invoice.Id)!));
    }

    [Fact]
    public async Task Listen_refreshes_the_hash_first_when_the_notification_carries_no_amount()
    {
        await using var h = new Harness();
        await h.Client.Validate();
        var invoice = await h.Mint(sats: 1_000);
        h.Transport.Intercept = (kind, envelope) =>
        {
            if (kind == "notification") envelope["notification"]!.AsObject().Remove("amount");
            return envelope;
        };

        using var listener = await h.Client.Listen(Bounded());
        var waiting = listener.WaitInvoice(Bounded());
        await h.Backend.SettleAsync(invoice.Id);
        var paid = await waiting.WaitAsync(WaitBound);

        Assert.Equal(LightningInvoiceStatus.Paid, paid.Status);
        Assert.Equal(invoice.Id, paid.Id);
        Assert.Equal(LightMoney.Satoshis(1_000), paid.AmountReceived); // recovered through lookup_invoice
        Assert.Equal(1, h.Transport.Count("lookup_invoice"));
    }

    [Fact]
    public async Task Listen_only_refreshes_the_memo_when_the_notification_lacks_finality()
    {
        await using var h = new Harness();
        await h.Client.Validate();
        var invoice = await h.Mint(sats: 1_000);
        await h.Client.GetInvoice(invoice.Id); // the cadence walk is done; every later walk is one the listener forced
        var walksBefore = h.Transport.Count("list_transactions");
        h.Transport.Intercept = (kind, envelope) =>
        {
            if (kind != "notification") return envelope;
            var payload = envelope["notification"]!.AsObject();
            payload.Remove("settled_at");
            payload.Remove("state");
            return envelope;
        };

        using var listener = await h.Client.Listen(Bounded());
        var waiting = listener.WaitInvoice(Bounded());
        await Task.Delay(200);
        Assert.False(waiting.IsCompleted);

        await h.Backend.SettleAsync(invoice.Id);
        var paid = await waiting.WaitAsync(WaitBound);

        Assert.Equal(LightningInvoiceStatus.Paid, paid.Status);
        Assert.Equal(invoice.Id, paid.Id);
        Assert.Equal(LightMoney.Satoshis(1_000), paid.AmountReceived);
        // Not settled directly: one bounded memo refresh found the settlement in the settled view
        // (a targeted walk stops as soon as every watched hash is seen: no unpaid view needed).
        Assert.Equal(walksBefore + 1, h.Transport.Count("list_transactions"));
        Assert.Equal(0, h.Transport.Count("lookup_invoice"));
    }

    [Fact]
    public async Task Listen_ignores_pushes_for_other_notification_types_and_dropped_pushes()
    {
        await using var h = new Harness();
        await h.Client.Validate();
        var invoice = await h.Mint(sats: 1_000);
        var walksBefore = h.Transport.Count("list_transactions");
        h.Transport.Intercept = (kind, envelope) =>
        {
            if (kind == "notification") envelope["notification_type"] = "payment_sent";
            return envelope;
        };

        var listener = await h.Client.Listen(Bounded());
        var waiting = listener.WaitInvoice(Bounded());
        await h.Backend.SettleAsync(invoice.Id);
        await Task.Delay(300);

        Assert.False(waiting.IsCompleted);
        Assert.Equal(walksBefore, h.Transport.Count("list_transactions"));
        // Disposing the listener ends the wait (disposed exactly once: Dispose is not idempotent).
        listener.Dispose();
        var stopped = await Record.ExceptionAsync(() => waiting);
        Assert.True(stopped is OperationCanceledException or System.Threading.Channels.ChannelClosedException);
    }

    [Fact]
    public async Task Listen_recovers_a_dropped_push_through_the_periodic_sweep()
    {
        await using var h = new Harness();
        await h.Client.Validate();
        var invoice = await h.Mint(sats: 1_000);
        h.Transport.DropNotifications = true;

        using var listener = new NwcNotificationListener(h.Client, h.Transport, h.State.Memo, NullLogger.Instance, sweepInterval: TimeSpan.FromMilliseconds(200));
        var waiting = listener.WaitInvoice(Bounded());
        await h.Backend.SettleAsync(invoice.Id);
        var paid = await waiting.WaitAsync(WaitBound);

        Assert.Equal(LightningInvoiceStatus.Paid, paid.Status);
        Assert.Equal(invoice.Id, paid.Id);
        Assert.Equal(LightMoney.Satoshis(1_000), paid.AmountReceived);
        Assert.True(h.Transport.Count("list_transactions") >= 1); // the sweep's walk, not a push, found it

        // The push path and the sweep share one queue: the settlement was emitted once.
        await Task.Delay(500);
        var again = listener.WaitInvoice(new CancellationTokenSource(TimeSpan.FromMilliseconds(300)).Token);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => again);
    }

    // ---- Listen: polling ----

    [Fact]
    public async Task Disposing_between_dequeue_and_channel_write_keeps_the_persisted_invoice_recoverable()
    {
        await using var h = new Harness(new TestkitWalletOptions { Notifications = false });
        h.Service.UppercaseSettlementHashes = true;
        var invoice = await h.Mint();
        await h.Backend.SettleAsync(invoice.Id);
        using var logger = new DeliveryBarrierLogger();
        using var listener = new NwcPollListener(h.State.Memo, logger);
        try
        {
            await logger.Dequeued.Task.WaitAsync(WaitBound);
            listener.Dispose();
        }
        finally { logger.Release.Set(); }
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => listener.WaitInvoice(Bounded()));
        Assert.True(Settlement.IsSettled(h.State.Memo.Lookup(invoice.Id)!));

        // The channel is only a hint. A fresh process restores the original mint
        // and discovers its wallet finality even though its prior hint was lost.
        var (_, restarted) = h.Restart();
        var recovered = await restarted.GetInvoice(invoice.Id, Bounded());
        Assert.NotNull(recovered);
        Assert.Equal(LightningInvoiceStatus.Paid, recovered.Status);
        Assert.Equal(invoice.Id, recovered.Id);
    }

    private sealed class DeliveryBarrierLogger : ILogger, IDisposable
    {
        public readonly TaskCompletionSource Dequeued = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public readonly ManualResetEventSlim Release = new();
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel level) => true;
        public void Log<TState>(LogLevel level, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter)
        {
            if (!formatter(state, exception).StartsWith("nwc.scan.settled", StringComparison.Ordinal)) return;
            Dequeued.TrySetResult();
            if (!Release.Wait(WaitBound)) throw new TimeoutException("test delivery barrier timed out");
        }
        public void Dispose() => Release.Dispose();
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task A_host_clock_invoice_never_drags_walks_to_the_start_of_history(bool lookupGranted)
    {
        var methods = lookupGranted
            ? TestkitWalletOptions.DefaultMethods
            : TestkitWalletOptions.DefaultMethods.Where(m => m != "lookup_invoice").ToList();
        await using var h = new Harness(new TestkitWalletOptions { OmitMintCreatedAt = true, Methods = methods });
        var invoice = await h.Mint();
        Assert.Null(h.State.Memo.Lookup(invoice.Id)!.CreatedAt); // only the host clock knew when it was minted

        // BTCPay restarts and polls the invoice: the stored row is of unknown age, not "created at 0".
        var (_, restarted) = h.Restart();
        for (var poll = 0; poll < 3; poll++)
        {
            Assert.Equal(LightningInvoiceStatus.Unpaid, (await restarted.GetInvoice(invoice.Id, Bounded())).Status);
            h.ClockOffsetSeconds += 12; // past every cadence: each poll walks
        }
        await h.Backend.SettleAsync(invoice.Id);
        Assert.Equal(LightningInvoiceStatus.Paid, (await restarted.GetInvoice(invoice.Id, Bounded())).Status);

        static long? From(JsonObject request) => request["from"] is { } from ? long.Parse(from.ToJsonString()) : null;
        var walks = h.Transport.Requests("list_transactions");
        Assert.DoesNotContain(walks, request => From(request) == 0);
        // Its age is learned from lookup_invoice when granted, else from the fallback window
        // that found it: no unbounded walk was needed.
        Assert.DoesNotContain(walks, request => From(request) is null);
        Assert.Equal(lookupGranted, h.Transport.Count("lookup_invoice") > 0);
    }

    [Fact]
    public async Task Listen_polls_the_memo_when_the_wallet_has_no_notifications()
    {
        await using var h = new Harness(new TestkitWalletOptions { Notifications = false });
        await h.Client.Validate();
        Assert.Empty(h.State.Capabilities!.Notifications);
        var invoice = await h.Mint(sats: 1_000); // minted first: the poll cadence is 3 s while it is fresh

        using var listener = await h.Client.Listen(Bounded());
        Assert.IsType<NwcPollListener>(listener);

        // Let the first tick's walk see the invoice still pending before settling, so the
        // settlement is found by the 3 s cadence, not the first walk. Only the memo's state is
        // pinned, not a request count: on a slow runner the first walk can straddle a second
        // tick, and the exact number of pages is the memo's business (ScanMemoTests).
        var deadline = DateTime.UtcNow.AddSeconds(10);
        while (h.State.Memo.RefreshedAt is null && DateTime.UtcNow < deadline) await Task.Delay(20);
        Assert.NotNull(h.State.Memo.RefreshedAt);
        Assert.False(Settlement.IsSettled(h.State.Memo.Lookup(invoice.Id)!));
        var walksBeforeSettlement = h.Transport.Count("list_transactions");
        Assert.True(walksBeforeSettlement >= 2, "the first walk reads the settled view and then the unpaid view for the pending invoice");

        await h.Backend.SettleAsync(invoice.Id);
        var paid = await listener.WaitInvoice(new CancellationTokenSource(TimeSpan.FromSeconds(20)).Token);

        Assert.Equal(LightningInvoiceStatus.Paid, paid.Status);
        Assert.Equal(invoice.Id, paid.Id);
        Assert.Equal(LightMoney.Satoshis(1_000), paid.AmountReceived);
        Assert.NotNull(paid.PaidAt);
        Assert.True(h.Transport.Count("list_transactions") > walksBeforeSettlement); // a later tick, not the first walk, saw the settlement
        Assert.Equal(0, h.Transport.Count("lookup_invoice"));
    }


    // ---- Reconcilability across pagination, long expiry and restart (Plugin Builder review of 0.4.8) ----

    private static WalletInvoice Filler(int n, long createdAt, bool settled) => new()
    {
        PaymentHash = n.ToString("x64"),
        Bolt11 = $"lnbcrt1filler{n}",
        AmountMsats = 1_000_000,
        CreatedAt = createdAt,
        ExpiresAt = createdAt + 86_400,
        State = settled ? InvoiceState.Settled : InvoiceState.Pending,
        SettledAt = settled ? createdAt : null,
        Preimage = settled ? new string('e', 64) : null,
    };

    /// <summary>Buries every invoice minted so far under <paramref name="count"/> newer wallet rows (half settled, half unpaid).</summary>
    private static void BuryUnderNewerRows(Harness h, int count)
    {
        var now = h.Now();
        for (var n = 1; n <= count; n++) h.Backend.Seed(Filler(n, now, settled: n % 2 == 0));
    }

    [Fact]
    public async Task A_paid_invoice_buried_under_hundreds_of_newer_rows_is_found_by_the_sweep()
    {
        await using var h = new Harness();
        await h.Client.Validate();
        var invoice = await h.Mint(sats: 1_000);
        BuryUnderNewerRows(h, 1_200); // the 0.4.8 memo read at most 500 rows per view and never reached this invoice
        h.Transport.DropNotifications = true;

        using var listener = new NwcNotificationListener(h.Client, h.Transport, h.State.Memo, NullLogger.Instance, sweepInterval: TimeSpan.FromMilliseconds(200));
        var waiting = listener.WaitInvoice(Bounded());
        await h.Backend.SettleAsync(invoice.Id);
        var paid = await waiting.WaitAsync(WaitBound);

        Assert.Equal(LightningInvoiceStatus.Paid, paid.Status);
        Assert.Equal(invoice.Id, paid.Id);
        Assert.Equal(LightMoney.Satoshis(1_000), paid.AmountReceived);
        Assert.True(h.Transport.Count("list_transactions") > 25, "the walk paged past the old 25-page cap");
        Assert.Equal(0, h.Transport.Count("lookup_invoice")); // list_transactions reached it: no fallback spent
        Assert.True(h.State.Memo.Complete);
        Assert.Equal(LightningInvoiceStatus.Paid, (await h.Client.GetInvoice(invoice.Id)).Status);
    }

    [Fact]
    public async Task A_paid_invoice_buried_under_hundreds_of_newer_rows_is_found_by_the_poll_listener()
    {
        await using var h = new Harness(new TestkitWalletOptions { Notifications = false, Methods = ["get_info", "make_invoice", "list_transactions"] });
        await h.Client.Validate();
        var invoice = await h.Mint(sats: 1_000);
        BuryUnderNewerRows(h, 1_200);
        await h.Backend.SettleAsync(invoice.Id);

        using var listener = await h.Client.Listen(Bounded());
        Assert.IsType<NwcPollListener>(listener);
        var paid = await listener.WaitInvoice(Bounded());

        Assert.Equal(LightningInvoiceStatus.Paid, paid.Status);
        Assert.Equal(invoice.Id, paid.Id);
        Assert.True(h.Transport.Count("list_transactions") > 25);
        Assert.Equal(0, h.Transport.Count("lookup_invoice")); // not granted, not needed
        Assert.False(h.State.Memo.IsWatched(invoice.Id)); // settled: it left the walk set, so the next tick is free
    }

    [Fact]
    public async Task A_hash_a_truncated_walk_cannot_reach_falls_back_to_lookup_invoice_when_granted()
    {
        // A wallet that ignores `offset` serves the same first page forever: the walk is truncated after two pages.
        await using var h = new Harness(new TestkitWalletOptions { DropOffset = true });
        await h.Client.Validate();
        var invoice = await h.Mint(sats: 1_000);
        BuryUnderNewerRows(h, 40);
        await h.Backend.SettleAsync(invoice.Id);
        h.Transport.DropNotifications = true;

        var paid = await h.Client.GetInvoice(invoice.Id);

        Assert.Equal(LightningInvoiceStatus.Paid, paid.Status);
        Assert.Equal(1, h.Transport.Count("lookup_invoice")); // spent only because list_transactions provably could not reach it
        Assert.True(h.State.Memo.Complete);
    }

    [Fact]
    public async Task A_hash_a_truncated_walk_cannot_reach_stays_Unpaid_and_watched_never_Expired()
    {
        await using var h = new Harness(new TestkitWalletOptions { DropOffset = true, Methods = ["get_info", "make_invoice", "list_transactions"] });
        await h.Client.Validate();
        var invoice = await h.Mint(sats: 1_000);
        BuryUnderNewerRows(h, 40);
        await h.Backend.SettleAsync(invoice.Id);

        var status = (await h.Client.GetInvoice(invoice.Id)).Status;

        Assert.Equal(LightningInvoiceStatus.Unpaid, status); // never Expired or null: BTCPay keeps the hash
        Assert.False(h.State.Memo.Complete);
        Assert.Equal(1, h.State.Memo.Unreached);
        Assert.True(h.State.Memo.IsWatched(invoice.Id)); // retried by every later refresh
        Assert.Equal(0, h.Transport.Count("lookup_invoice"));
    }

    [Fact]
    public async Task CreateInvoice_caps_the_expiry_at_a_day_and_passes_shorter_ones_through()
    {
        await using var h = new Harness();
        await h.Client.Validate();

        var capped = await h.Mint(sats: 1_000, minutes: 48 * 60); // a store expiration BTCPay permits
        var cappedRow = (await h.Backend.LookupAsync(capped.Id, null, CancellationToken.None))!;
        Assert.Equal((long)ReceiveOnlyNwcClient.MaxInvoiceExpiry.TotalSeconds, cappedRow.ExpiresAt - cappedRow.CreatedAt);
        Assert.InRange((capped.ExpiresAt - DateTimeOffset.UtcNow).TotalSeconds, 24 * 3600 - 5, 24 * 3600 + 1);

        var asked = await h.Mint(sats: 1_000, minutes: 15);
        var askedRow = (await h.Backend.LookupAsync(asked.Id, null, CancellationToken.None))!;
        Assert.Equal(15 * 60, askedRow.ExpiresAt - askedRow.CreatedAt);
    }

    [Fact]
    public async Task A_day_long_invoice_stays_watched_and_settles_near_its_end()
    {
        await using var h = new Harness(new TestkitWalletOptions { Methods = ["get_info", "make_invoice", "list_transactions"] });
        await h.Client.Validate();
        var invoice = await h.Mint(sats: 1_000, minutes: 24 * 60); // the longest this backend mints
        h.ClockOffsetSeconds = 23 * 3600 + 50 * 60; // ten minutes before it expires, on every clock the wallet and the memo share

        await h.State.Memo.RefreshAsync(force: true, CancellationToken.None);
        Assert.True(h.State.Memo.IsWatched(invoice.Id));
        Assert.Equal(LightningInvoiceStatus.Unpaid, (await h.Client.GetInvoice(invoice.Id)).Status);

        await h.Backend.SettleAsync(invoice.Id);
        await h.State.Memo.RefreshAsync(force: true, CancellationToken.None);
        var paid = await h.Client.GetInvoice(invoice.Id);

        Assert.Equal(LightningInvoiceStatus.Paid, paid.Status);
        Assert.Equal(LightMoney.Satoshis(1_000), paid.AmountReceived);
        Assert.Equal(0, h.Transport.Count("lookup_invoice"));
    }

    [Fact]
    public async Task A_minted_invoice_is_committed_before_it_is_returned()
    {
        await using var h = new Harness();
        await h.Client.Validate();

        var invoice = await h.Mint(sats: 1_000, minutes: 10);

        var stored = await h.Invoices.FindAsync(invoice.Id, CancellationToken.None);
        Assert.NotNull(stored);
        Assert.Equal(invoice.BOLT11, stored.Bolt11);
        Assert.Equal(1_000_000, stored.AmountMsats);
        Assert.Equal(600, stored.ExpiresAt - stored.CreatedAt);
    }

    [Fact]
    public async Task A_restart_restores_a_minted_invoice_and_walks_from_its_creation_time()
    {
        // No lookup_invoice: before the plugin stored its invoices this hash was "of unknown
        // age" after a restart and cost a 24-hour window walk, then a walk of the whole history.
        await using var h = new Harness(new TestkitWalletOptions { Methods = ["get_info", "make_invoice", "list_transactions"] });
        await h.Client.Validate();
        var invoice = await h.Mint(sats: 1_000);
        var stored = await h.Invoices.FindAsync(invoice.Id, CancellationToken.None);
        var (restarted, client) = h.Restart();
        var requestsBefore = h.Transport.Requests("list_transactions").Count;

        var unpaid = await client.GetInvoice(invoice.Id);

        Assert.Equal(LightningInvoiceStatus.Unpaid, unpaid.Status);
        Assert.Equal(invoice.BOLT11, unpaid.BOLT11); // the stored row, not a synthetic answer
        Assert.Equal(LightMoney.Satoshis(1_000), unpaid.Amount);
        Assert.True(restarted.Memo.IsWatched(invoice.Id));
        var walks = h.Transport.Requests("list_transactions").Skip(requestsBefore).ToList();
        Assert.NotEmpty(walks);
        Assert.All(walks, w => Assert.Equal(stored!.CreatedAt - ScanMemo.OverlapSeconds, w["from"]!.GetValue<long>()));

        await h.Backend.SettleAsync(invoice.Id); // paid after the restart
        h.ClockOffsetSeconds += 15;
        var paid = await client.GetInvoice(invoice.Id);
        Assert.Equal(LightningInvoiceStatus.Paid, paid.Status);
        Assert.Equal(invoice.Id, Assert.Single(restarted.Memo.DrainNewlySettled()).PaymentHash);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("different-wallet:public-client")]
    public async Task A_stored_mint_with_unknown_or_different_account_never_joins_the_current_wallet_watch(string? identity)
    {
        await using var h = new Harness();
        var invoice = await h.Mint();
        var stored = (await h.Invoices.FindAsync(invoice.Id, CancellationToken.None))!;
        stored.ConnectionId = identity;
        await h.Invoices.UpdateAsync(stored, CancellationToken.None);
        await h.Backend.SettleAsync(invoice.Id);
        var (state, client) = h.Restart();
        var scans = h.Transport.Requests("list_transactions").Count;
        var lookups = h.Transport.Requests("lookup_invoice").Count;
        Assert.Equal(LightningInvoiceStatus.Unpaid, (await client.GetInvoice(invoice.Id)).Status);
        Assert.Null(await client.RefreshHashAsync(invoice.Id, CancellationToken.None));
        Assert.False(state.Memo.IsWatched(invoice.Id));
        Assert.Equal(scans, h.Transport.Requests("list_transactions").Count);
        Assert.Equal(lookups, h.Transport.Requests("lookup_invoice").Count);
    }

    [Fact]
    public async Task An_invoice_paid_while_the_server_was_down_is_paid_on_the_first_ask_after_the_restart()
    {
        await using var h = new Harness(new TestkitWalletOptions { Methods = ["get_info", "make_invoice", "list_transactions"] });
        await h.Client.Validate();
        var invoice = await h.Mint(sats: 1_000, minutes: 10);
        await h.Backend.SettleAsync(invoice.Id);
        h.ClockOffsetSeconds += 3 * 86_400; // a long outage: far past the expiry, the grace and the fallback window
        var (_, client) = h.Restart();

        var paid = await client.GetInvoice(invoice.Id);

        Assert.Equal(LightningInvoiceStatus.Paid, paid.Status);
        Assert.Equal(LightMoney.Satoshis(1_000), paid.AmountReceived);
    }

    [Fact]
    public async Task A_restarted_connection_learns_lookup_invoice_from_the_info_event_and_finds_an_old_hash()
    {
        await using var h = new Harness();
        await h.Client.Validate();
        var invoice = await h.Mint(sats: 1_000);
        await h.Backend.SettleAsync(invoice.Id);
        var getInfoBefore = h.Transport.Count("get_info");
        var lookupsBefore = h.Transport.Count("lookup_invoice");
        var walksBefore = h.Transport.Count("list_transactions");

        // BTCPay restarts with no stored row for the hash (minted before the plugin kept one): nothing remembered, no preflight.
        var restarted = new NwcConnectionState(h.State.Uri, allowSpendCapableWallet: false, h.Transport, new InMemoryInvoiceStore(), h.Now, NullLogger.Instance);
        var client = new ReceiveOnlyNwcClient(restarted, Network.RegTest, NullLogger.Instance);
        Assert.Null(restarted.Capabilities);

        var paid = await client.GetInvoice(invoice.Id);

        Assert.Equal(LightningInvoiceStatus.Paid, paid.Status);
        Assert.Equal(LightMoney.Satoshis(1_000), paid.AmountReceived);
        Assert.NotNull(restarted.Capabilities); // learned from the info event
        Assert.True(restarted.LookupInvoiceGranted);
        Assert.Equal(getInfoBefore, h.Transport.Count("get_info")); // no preflight was needed
        Assert.Equal(lookupsBefore + 1, h.Transport.Count("lookup_invoice")); // the single-hash path, first
        Assert.Equal(walksBefore, h.Transport.Count("list_transactions")); // no window walk was needed
    }

    [Fact]
    public async Task A_restarted_connection_without_lookup_invoice_walks_for_an_old_hash()
    {
        await using var h = new Harness(new TestkitWalletOptions { Methods = ["get_info", "make_invoice", "list_transactions"] });
        await h.Client.Validate();
        var invoice = await h.Mint(sats: 1_000);
        await h.Backend.SettleAsync(invoice.Id);

        var restarted = new NwcConnectionState(h.State.Uri, allowSpendCapableWallet: false, h.Transport, new InMemoryInvoiceStore(), h.Now, NullLogger.Instance);
        var client = new ReceiveOnlyNwcClient(restarted, Network.RegTest, NullLogger.Instance);

        var paid = await client.GetInvoice(invoice.Id);

        Assert.Equal(LightningInvoiceStatus.Paid, paid.Status);
        Assert.NotNull(restarted.Capabilities);
        Assert.False(restarted.LookupInvoiceGranted);
        Assert.Equal(0, h.Transport.Count("lookup_invoice"));
    }

    // ---- Receive-only surface ----

    [Fact]
    public async Task Every_send_side_member_throws_and_never_reaches_the_wallet()
    {
        await using var h = new Harness(new TestkitWalletOptions { ExtraGrantedMethods = ["pay_invoice", "pay_keysend"] }, allowSpend: true);
        await h.Client.Validate();
        var client = h.Client;

        var calls = new Func<Task>[]
        {
            () => client.Pay((PayInvoiceParams)null!),
            () => client.Pay("lnbcrt1dummy", (PayInvoiceParams)null!),
            () => client.Pay("lnbcrt1dummy"),
            () => client.OpenChannel(null!),
            () => client.GetDepositAddress(),
            () => client.ConnectTo(null!),
            () => client.CancelInvoice("0000"),
            () => client.ListChannels(),
            () => client.GetPayment(new string('0', 64)),
            () => client.ListPayments(),
            () => client.ListPayments(null!),
        };
        foreach (var call in calls)
        {
            var error = await Assert.ThrowsAsync<NotSupportedException>(call);
            Assert.Equal(ReceiveOnlyNwcClient.ReceiveOnlyMessage, error.Message);
        }

        Assert.False(h.Transport.RequestCount.ContainsKey("pay_invoice"));
        Assert.False(h.Transport.RequestCount.ContainsKey("pay_keysend"));
        Assert.False(h.Transport.RequestCount.ContainsKey("multi_pay_invoice"));
        Assert.False(h.Transport.RequestCount.ContainsKey("multi_pay_keysend"));
        Assert.Equal(["get_info"], h.Transport.RequestCount.Keys);
    }

    [Fact]
    public async Task GetInfo_is_not_supported_and_GetBalance_works_when_granted()
    {
        await using var h = new Harness();
        await h.Client.Validate();
        await Assert.ThrowsAsync<NotSupportedException>(() => h.Client.GetInfo());

        var invoice = await h.Mint(sats: 1_500);
        await h.Backend.SettleAsync(invoice.Id);
        var balance = await h.Client.GetBalance();
        Assert.Equal(LightMoney.Satoshis(1_500), balance.OffchainBalance.Local);
        Assert.Equal(1, h.Transport.Count("get_balance"));

        await using var ungranted = new Harness(new TestkitWalletOptions { Methods = ["get_info", "make_invoice", "list_transactions"] });
        await ungranted.Client.Validate();
        await Assert.ThrowsAsync<NotSupportedException>(() => ungranted.Client.GetBalance());
        Assert.Equal(0, ungranted.Transport.Count("get_balance"));
    }

    // ---- Secret hygiene ----

    [Fact]
    public async Task Nothing_the_client_shows_or_throws_carries_the_connection_secret()
    {
        await using var h = new Harness(new TestkitWalletOptions { ExtraGrantedMethods = ["pay_invoice"], Lud16 = "shop@example.org" });

        Assert.Equal("OpenReceive (receive-only NWC) wss://relay.test shop@example.org", h.Client.DisplayName);
        h.AssertNoSecret(h.Client.DisplayName);
        Assert.Equal(new Uri("wss://relay.test"), h.Client.ServerUri);
        h.AssertNoSecret(h.Client.ServerUri?.ToString());
        h.AssertNoSecret(h.Client.Uri.Redacted);
        Assert.Contains(NwcUri.RedactedSecret, h.Client.Uri.Redacted);

        var report = await h.Client.PreflightAsync(CancellationToken.None);
        Assert.False(report.Ok);
        h.AssertNoSecret(report.Message);
        h.AssertNoSecret(report.Code);

        var validation = await h.Client.Validate();
        h.AssertNoSecret(validation?.ErrorMessage);

        // Only ToString() carries it, by design: it is what BTCPay persists.
        Assert.Contains(h.Secret, h.Client.ToString());
    }
}
