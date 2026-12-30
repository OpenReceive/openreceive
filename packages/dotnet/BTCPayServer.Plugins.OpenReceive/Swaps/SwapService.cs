#nullable enable
using BTCPayServer.Plugins.OpenReceive.Nwc;
using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using BTCPayServer.Plugins.OpenReceive.Data;
using BTCPayServer.Plugins.OpenReceive.Settings;
using Microsoft.Extensions.Logging;

namespace BTCPayServer.Plugins.OpenReceive.Swaps;

/// <summary>
/// The swap rail (plugin plan design S): the payer's altcoin deposit is swapped by the
/// provider INTO the invoice's existing Lightning BOLT11, the one BTCPay minted in the
/// NWC wallet through our client. Settlement is BTCPay's own LightningListener; this
/// service owns provider orders, their recovery and refunds. Wallet settlement and
/// provider workflow recovery stay independent (swap-operations.md).
/// </summary>
public sealed class SwapService
{
    public const string PluginReasonReminted = "invoice_reminted_after_partial_payment";
    public const int ReserveWindowSeconds = 60;
    public const int NoDepositGraceSeconds = 15 * 60;
    public const int CompletedWithoutSettlementSeconds = 30 * 60;
    /// <summary>Provider poll cadence while the deposit could still change the outcome.</summary>
    public const int PollSeconds = 5;
    /// <summary>Provider poll cadence once the invoice's Lightning side settled.</summary>
    public const int SettledPollSeconds = 30;
    public const int PollBatchSize = 200;
    /// <summary>A refusal for rate is logged once in this many seconds per provider, path and reason.</summary>
    public const int RateLimitLogIntervalSeconds = 60;
    private const int MutateAttempts = 3;
    public static readonly TimeSpan RecommendedInvoiceExpiration = TimeSpan.FromMinutes(60);
    public static readonly TimeSpan MinimumInvoiceExpiration = TimeSpan.FromMinutes(45);

    private readonly ISwapStore _store;
    private readonly SwapProviderPool _providers;
    private readonly ISwapSettingsSource _settings;
    private readonly ISwapInvoiceSource _invoices;
    private readonly ILogger<SwapService> _logger;
    private readonly Func<long> _clock;
    private readonly Dictionary<string, long> _rateLimitLoggedAt = new(StringComparer.Ordinal);

    public SwapService(
        ISwapStore store,
        SwapProviderPool providers,
        ISwapSettingsSource settings,
        ISwapInvoiceSource invoices,
        ILogger<SwapService> logger,
        Func<long>? clock = null)
    {
        _store = store;
        _providers = providers;
        _settings = settings;
        _invoices = invoices;
        _logger = logger;
        _clock = clock ?? (static () => DateTimeOffset.UtcNow.ToUnixTimeSeconds());
    }

    public long Now => _clock();

    // ---- Availability: which pills the checkout shows, and why not ----

    public async Task<SwapAvailability> AvailabilityAsync(SwapInvoiceContext invoice, CancellationToken cancellationToken)
    {
        if (!invoice.LightningNodeIsOpenReceive) return SwapAvailability.NotOffered("lightning_node_not_openreceive");
        var settings = await _settings.GetAsync(invoice.StoreId);
        if (!settings.SwapsEnabled) return SwapAvailability.NotOffered("swaps_disabled");
        var providers = await _providers.ProvidersAsync(invoice.StoreId, cancellationToken);
        if (providers.Count == 0) return SwapAvailability.NotOffered("provider_unconfigured");
        if (!invoice.Payable) return SwapAvailability.NotOffered("invoice_not_payable");
        if (invoice.TopUp) return SwapAvailability.NotOffered("top_up_invoice");
        if (invoice.Bolt11 is null || invoice.PaymentHash is null) return SwapAvailability.NotOffered("no_lightning_prompt");
        if (invoice.HasPartialPayments) return SwapAvailability.NotOffered("partial_payment");
        var reminted = (await _store.ForInvoiceAsync(invoice.InvoiceId, cancellationToken)).Any(r => r.PluginReason == PluginReasonReminted);
        if (reminted) return SwapAvailability.NotOffered("invoice_reminted");

        var bolt11 = invoice.Bolt11;
        var paymentHash = invoice.PaymentHash;
        var amountMsats = invoice.InvoiceAmountMsats;
        if (amountMsats <= 0) return SwapAvailability.NotOffered("top_up_invoice");

        var provider = await _providers.SelectForCreateAsync(invoice.StoreId, cancellationToken) ?? providers[0];
        var enabled = OpenReceiveTables.SwapPayInAssets;
        var asked = new HashSet<string>(StringComparer.Ordinal);
        int minimumSeconds;
        IReadOnlyList<SwapProviderAsset> catalog;
        while (true)
        {
            asked.Add(provider.Name);
            minimumSeconds = provider.InvoiceExpirySeconds;
            var remaining = invoice.ExpiresAt - _clock();
            if (remaining < minimumSeconds)
            {
                return new SwapAvailability(false, "invoice_expires_too_soon", Array.Empty<SwapAssetOffer>(), bolt11, paymentHash, amountMsats, minimumSeconds);
            }
            var current = provider;
            try
            {
                catalog = await ThroughProviderAsync(current, () => current.PayInAssetCatalogAsync(cancellationToken));
                _providers.MarkHealthy(current);
                break;
            }
            catch (Exception e) when (e is not OperationCanceledException)
            {
                _providers.MarkFailed(current);
                _logger.LogWarning("swap.catalog.failed provider={Provider} error={Error}", current.Name, SecretSafeDiagnostics.Text(e.Message));
                // The pool now names the backup ("backup only while the primary is down"), and it
                // is asked in this same answer: the payer who found the primary down would
                // otherwise see every asset unavailable until the page was loaded again. Each
                // provider is asked once.
                var next = await _providers.SelectForCreateAsync(invoice.StoreId, cancellationToken);
                if (next is not null && !asked.Contains(next.Name))
                {
                    provider = next;
                    continue;
                }
                var failure = SwapTransportFailures.Classify(e) == SwapTransportFailure.RateLimited ? "provider_rate_limited" : "provider_unreachable";
                var unavailable = enabled.Select(asset => Offer(asset, false, failure, FixedFloatQuote.AvailabilityMessage(failure))).ToList();
                return new SwapAvailability(true, null, unavailable, bolt11, paymentHash, amountMsats, minimumSeconds);
            }
        }
        var offers = new List<SwapAssetOffer>();
        foreach (var asset in enabled)
        {
            var entry = catalog.FirstOrDefault(c => c.PayAsset == asset);
            if (entry is null)
            {
                offers.Add(Offer(asset, false, "pair_temporarily_unavailable", FixedFloatQuote.AvailabilityMessage("pair_temporarily_unavailable")));
                continue;
            }
            if (entry.Available == false)
            {
                var reason = entry.UnavailableReason ?? "pair_temporarily_unavailable";
                offers.Add(Offer(asset, false, reason, entry.UnavailableMessage ?? FixedFloatQuote.AvailabilityMessage(reason)));
                continue;
            }
            if (entry.MinimumInvoiceAmountMsats is { } min && amountMsats < min)
            {
                offers.Add(Offer(asset, false, "amount_too_small", FixedFloatQuote.AvailabilityMessage("amount_too_small"),
                    Limit("at least", min, entry.MinimumPayAmount, invoice, amountMsats, asset)));
                continue;
            }
            if (entry.MaximumInvoiceAmountMsats is { } max && amountMsats > max)
            {
                offers.Add(Offer(asset, false, "amount_too_large", FixedFloatQuote.AvailabilityMessage("amount_too_large"),
                    Limit("at most", max, entry.MaximumPayAmount, invoice, amountMsats, asset)));
                continue;
            }
            offers.Add(Offer(asset, true, null, null));
        }
        return new SwapAvailability(true, null, offers, bolt11, paymentHash, amountMsats, minimumSeconds);
    }

    private static SwapAssetOffer Offer(string asset, bool available, string? reason, string? message, SwapOfferLimit? limit = null)
    {
        var info = OpenReceiveTables.SwapAssetInfo[asset];
        return new SwapAssetOffer(asset, info.Label, info.NetworkLabel, available, reason, message, limit);
    }

    /// <summary>
    /// The bound in the invoice's currency, at the invoice's own rate (price / msats), rounded
    /// away from the bound so the shopper never lands exactly on a refused amount; the
    /// provider's pay-asset figure when the invoice carries no price.
    /// </summary>
    private static SwapOfferLimit? Limit(string word, long boundMsats, string? payAmount, SwapInvoiceContext invoice, long amountMsats, string asset)
    {
        if (invoice.InvoicePrice > 0 && invoice.InvoiceCurrency.Length > 0 && amountMsats > 0)
        {
            var fiat = invoice.InvoicePrice * boundMsats / amountMsats;
            var rounded = word == "at least" ? Math.Ceiling(fiat * 100) / 100 : Math.Floor(fiat * 100) / 100;
            return new SwapOfferLimit(word, rounded, invoice.InvoiceCurrency);
        }
        return payAmount is not null && decimal.TryParse(payAmount, System.Globalization.NumberStyles.Number, System.Globalization.CultureInfo.InvariantCulture, out var pay)
            ? new SwapOfferLimit(word, pay, OpenReceiveTables.SwapAssetInfo[asset].Label)
            : null;
    }

    // ---- Create / read / refund (payer routes) ----

    public async Task<SwapCheckoutModel> CreateAsync(string invoiceId, string payInAsset, CancellationToken cancellationToken)
    {
        if (!SwapAssets.IsSwapPayInAsset(payInAsset))
        {
            throw new SwapRequestException(400, "invalid_pay_in_asset", "Unknown pay-in asset.");
        }
        // One creation at a time per invoice + asset, across every BTCPay worker (a Postgres
        // advisory lock at runtime). The invoice is read INSIDE the lock: a payer who waited
        // behind another create sees the invoice as it is now (paid, expired, partially paid),
        // not as it was when the request arrived.
        await using var dbLock = await _store.LockAsync($"create:{invoiceId}:{payInAsset}", cancellationToken);
        var invoice = await _invoices.LoadAsync(invoiceId, cancellationToken) ?? throw new SwapRequestException(404, "invoice_not_found", "Invoice not found.");
        var now = _clock();
        var live = await _store.FindLiveAsync(invoice.InvoiceId, payInAsset, cancellationToken);
        // Existing recovery remains accessible when new swaps are disabled or the invoice changed.
        if (live is not null && !Supersedable(live, now)) return Model(live, invoice);
        await using var recoveryLock = live is null ? null : await _store.LockAsync($"refund:{live.Id}", cancellationToken);
        if (live is not null)
        {
            live = await _store.GetAsync(live.Id, cancellationToken) ?? throw new InvalidOperationException("Swap disappeared.");
            try { await RefreshRowAsync(live, cancellationToken); }
            catch (Exception e) when (e is not OperationCanceledException)
            {
                throw new SwapRequestException(503, "provider_refresh_failed", "The existing swap could not be refreshed. Its recovery remains available; retry shortly.");
            }
            live = await _store.GetAsync(live.Id, cancellationToken) ?? throw new InvalidOperationException("Swap disappeared.");
            if (!Supersedable(live, now) && !live.IsTerminal) return Model(live, invoice);
        }
        var availability = await AvailabilityAsync(invoice, cancellationToken);
        if (!availability.Offered)
        {
            throw new SwapRequestException(409, availability.Reason ?? "swaps_unavailable", availability.Reason switch
            {
                "invoice_expires_too_soon" => $"This invoice expires in {Math.Max(0, (invoice.ExpiresAt - _clock()) / 60)} minutes; a swap needs at least {availability.MinimumInvoiceSeconds / 60}.",
                "partial_payment" => "This invoice already received a partial Lightning payment; finish paying it over Lightning.",
                _ => "Swaps are not available for this invoice.",
            });
        }
        // Every known asset is in the offer list (unavailable ones too); the unknown ones were refused above.
        var offer = availability.Assets.First(a => a.PayInAsset == payInAsset);
        if (!offer.Available)
        {
            throw new SwapRequestException(409, offer.Reason ?? "asset_unavailable", offer.Message ?? "This asset is temporarily unavailable.");
        }

        var order = await CreateProviderOrderAsync(invoice.StoreId, new CreateSwapInput(payInAsset, availability.Bolt11!, availability.InvoiceAmountMsats), cancellationToken);
        var row = new OpenReceiveSwap
        {
            StoreId = invoice.StoreId,
            InvoiceId = invoice.InvoiceId,
            PaymentHash = availability.PaymentHash!,
            Bolt11 = availability.Bolt11!,
            InvoiceAmountMsats = availability.InvoiceAmountMsats,
            CreatedAt = now,
            UpdatedAt = now,
            StateChangedAt = now,
            LastPolledAt = now,
            LastObservedAt = now,
            NextPollAt = now + PollSeconds,
        };
        Apply(row, order, now);
        try
        {
            if (live is not null) await _store.ReplaceAsync(live, row, now, cancellationToken);
            else await _store.InsertAsync(row, cancellationToken);
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            // A lost commit response is not a license to mint again. Re-read this same order.
            var committed = await _store.FindProviderOrderAsync(row.Provider, row.ProviderOrderId, cancellationToken);
            if (committed is null || committed.InvoiceId != invoiceId || committed.PayInAsset != payInAsset)
                throw new SwapRequestException(503, "swap_persistence_failed", "The swap could not be saved. Existing payment recovery remains available.");
            row = committed;
        }
        _logger.LogInformation("swap.created invoice={Invoice} asset={Asset} provider={Provider} order={Order} state={State}",
            invoice.InvoiceId, payInAsset, row.Provider, row.ProviderOrderId, row.State);
        return Model(row, invoice);
    }

    /// <summary>Near the provider deadline and freshly observed unfunded: retire instructions while retaining recovery.</summary>
    private static bool Supersedable(OpenReceiveSwap live, long now) =>
        live.RetiredAt is null && live.State == "awaiting_deposit" && live.DepositTxId is null && live.ProviderExpiresAt - ReserveWindowSeconds <= now;

    private async Task<SwapOrder> CreateProviderOrderAsync(string storeId, CreateSwapInput input, CancellationToken cancellationToken)
    {
        var providers = await _providers.ProvidersAsync(storeId, cancellationToken);
        var preferred = await _providers.SelectForCreateAsync(storeId, cancellationToken);
        var ordered = preferred is null ? providers : new[] { preferred }.Concat(providers.Where(p => p.Name != preferred.Name)).ToList();
        Exception? last = null;
        foreach (var provider in ordered)
        {
            try
            {
                var order = await ThroughProviderAsync(provider, () =>
                {
                    // Refuse before any other work for the order when the provider guard
                    // would refuse the create anyway: a refused swap then costs nothing.
                    provider.AssertCreateAvailable();
                    return provider.CreateSwapAsync(input, cancellationToken);
                });
                _providers.MarkHealthy(provider);
                return order;
            }
            catch (Exception e) when (e is not OperationCanceledException)
            {
                last = e;
                var failure = SwapTransportFailures.Classify(e);
                _logger.LogWarning("swap.create.failed provider={Provider} failure={Failure} error={Error}", provider.Name, failure, SecretSafeDiagnostics.Text(e.Message));
                if (failure is SwapTransportFailure.Unreachable or SwapTransportFailure.RateLimited)
                {
                    _providers.MarkFailed(provider);
                    continue; // backup only while the primary is down
                }
                break; // an application-level refusal is not something the backup fixes
            }
        }
        var classified = last is null ? null : SwapTransportFailures.Classify(last);
        // The provider's own words stay in the log line above; the anonymous payer gets stable wording.
        throw classified switch
        {
            SwapTransportFailure.RateLimited => new SwapRequestException(503, "provider_rate_limited", "The swap provider is rate limited. Try again in a minute."),
            SwapTransportFailure.Unreachable => new SwapRequestException(502, "provider_unreachable", "The swap provider is temporarily unreachable."),
            _ => new SwapRequestException(502, "provider_refused", "The swap provider refused the order. Try another asset, or pay the Lightning invoice."),
        };
    }

    public async Task<SwapRecoveryPage?> RecoveryAsync(string invoiceId, string? after, int limit, CancellationToken cancellationToken)
    {
        var invoice = await _invoices.LoadAsync(invoiceId, cancellationToken);
        if (invoice is null) return null;
        limit = Math.Clamp(limit, 1, 100);
        var rows = await _store.RecoveryForInvoiceAsync(invoiceId, after, limit + 1, cancellationToken);
        return new SwapRecoveryPage(rows.Take(limit).Select(row => Model(row, invoice)).ToArray(), rows.Count > limit ? rows[limit - 1].Id : null);
    }

    public async Task<SwapCheckoutModel?> GetAsync(string invoiceId, string swapId, CancellationToken cancellationToken)
    {
        var row = await _store.GetAsync(swapId, cancellationToken);
        if (row is null || !string.Equals(row.InvoiceId, invoiceId, StringComparison.Ordinal)) return null;
        return Model(row, await _invoices.LoadAsync(invoiceId, cancellationToken));
    }

    public async Task<SwapCheckoutModel> RefundAsync(string invoiceId, string swapId, string refundAddress, CancellationToken cancellationToken)
    {
        // The first refund address the provider accepts is final: one refund request at a
        // time per swap, across workers, and the row is read inside that lock.
        await using var dbLock = await _store.LockAsync($"refund:{swapId}", cancellationToken);
        var row = await _store.GetAsync(swapId, cancellationToken);
        if (row is null || !string.Equals(row.InvoiceId, invoiceId, StringComparison.Ordinal))
        {
            throw new SwapRequestException(404, "swap_not_found", "Swap not found.");
        }
        var address = refundAddress.Trim();
        var assetInfo = OpenReceiveTables.SwapAssetInfo[row.PayInAsset];
        if (SwapAddress.RefundAddressError(row.PayInAsset, address, assetInfo.NetworkLabel) is { } error)
        {
            throw new SwapRequestException(400, "invalid_refund_address", error);
        }
        if (row.RefundAddress is not null)
        {
            throw new SwapRequestException(409, "refund_already_requested", "A refund address was already submitted for this swap.");
        }
        var provider = await _providers.ByNameAsync(row.StoreId, row.Provider, cancellationToken)
                       ?? throw new SwapRequestException(409, "provider_unconfigured", "The swap provider for this order is no longer configured.");
        var now = _clock();
        var fresh = await ThroughProviderAsync(provider, () => provider.GetStatusAsync(ToOrder(row), cancellationToken));
        Apply(row, fresh, now);
        if (row.State != "refund_required")
        {
            await SaveAsync(row, cancellationToken);
            throw new SwapRequestException(409, "refund_not_required", $"The provider reports this swap as {row.State}; a refund cannot be requested now.");
        }
        await ThroughProviderAsync(provider, async () =>
        {
            await provider.RequestRefundAsync(ToOrder(row), address, cancellationToken);
            return true;
        });
        // The provider has the address now: this write must land whatever the poller did meanwhile.
        row = await MutateAsync(row.Id, r =>
        {
            Apply(r, fresh, now);
            r.RefundAddress = address;
            r.State = "refund_pending";
            Touch(r, now, stateChanged: true);
        }, cancellationToken);
        _logger.LogInformation("swap.refund.requested swap={Swap} provider={Provider} order={Order}", row.Id, row.Provider, row.ProviderOrderId);
        return Model(row, await _invoices.LoadAsync(invoiceId, cancellationToken));
    }

    // ---- Merchant side ----

    public Task<IReadOnlyList<OpenReceiveSwap>> ForInvoiceAsync(string invoiceId, CancellationToken cancellationToken) => _store.ForInvoiceAsync(invoiceId, cancellationToken);
    public Task<IReadOnlyList<OpenReceiveSwap>> ForStoreAsync(string storeId, int limit, CancellationToken cancellationToken) => _store.ForStoreAsync(storeId, limit, cancellationToken);
    public Task<int> CountAttentionAsync(string storeId, CancellationToken cancellationToken) => _store.CountAttentionAsync(storeId, cancellationToken);

    // ---- Poller ----

    /// <summary>One pass over the rows whose cadence is due: refresh provider state for each.</summary>
    public async Task<int> PollOnceAsync(CancellationToken cancellationToken)
    {
        var now = _clock();
        var refreshed = 0;
        foreach (var candidate in await _store.DueAsync(now, PollBatchSize, cancellationToken))
        {
            var owner = Guid.NewGuid().ToString("N");
            var row = await _store.ClaimPollAsync(candidate.Id, now, owner, 90, cancellationToken);
            if (row is null) continue;
            try
            {
                await RefreshRowAsync(row, cancellationToken);
                if (row.LastObservedAt == now) refreshed++;
            }
            catch (SwapRequestException e) when (e.Code == "provider_unconfigured")
            {
                row.NextPollAt = now + 60;
                await SaveAsync(row, cancellationToken);
            }
            catch (SwapWeightBudgetException e)
            {
                // No provider I/O happened. Keep its place ahead of recently served rows, and
                // come back when the guard can allow the call: the end of its stand-off, or
                // the moment its window rolls.
                row.NextPollAt = Math.Max(now + 1, e.RetryAt);
                await SaveAsync(row, cancellationToken);
            }
            catch (SwapConcurrencyException) { /* A newer refund/payment stamp wins. */ }
            catch (Exception e) when (e is not OperationCanceledException)
            {
                _logger.LogWarning("swap.poll.failed swap={Swap} provider={Provider} type={ErrorType}", row.Id, row.Provider, e.GetType().Name);
                row.LastPolledAt = now;
                row.NextPollAt = now + (SwapTransportFailures.Classify(e) == SwapTransportFailure.RateLimited ? 60 : PollIntervalSeconds(row));
                await SaveAsync(row, cancellationToken);
            }
            finally
            {
                await _store.ReleasePollAsync(row.Id, owner, CancellationToken.None);
            }
        }
        return refreshed;
    }

    /// <summary>
    /// Rows the poller still refreshes: live, and not a completed order whose Lightning side
    /// already settled — that swap is done; the row stays as the record, off the hot set.
    /// </summary>
    public static bool IsPolled(OpenReceiveSwap row) => row.RecoveryRefreshRequired || (!row.IsTerminal && !(row.State == "completed" && row.WalletSettledAt is not null));

    /// <summary>5 s while the deposit could still change the outcome; 30 s once the invoice's Lightning side settled.</summary>
    public static int PollIntervalSeconds(OpenReceiveSwap row) => row.WalletSettledAt is null ? PollSeconds : SettledPollSeconds;

    /// <summary>The poller's selection rule; <see cref="EfSwapStore.DueAsync"/> is the same rule in SQL.</summary>
    public static bool IsDue(OpenReceiveSwap row, long now) =>
        IsPolled(row) && (row.PollLeaseUntil is null || row.PollLeaseUntil <= now)
        && (row.NextPollAt is null || row.NextPollAt <= now)
        && (row.RecoveryRefreshRequired || row.LastPolledAt is not { } last || now - last >= PollIntervalSeconds(row));

    public async Task RefreshRowAsync(OpenReceiveSwap row, CancellationToken cancellationToken)
    {
        var now = _clock();
        var provider = await _providers.ByNameAsync(row.StoreId, row.Provider, cancellationToken);
        if (provider is null)
        {
            _logger.LogWarning("swap.poll.provider_missing swap={Swap} provider={Provider}", row.Id, row.Provider);
            throw new SwapRequestException(503, "provider_unconfigured", "Restore this order’s original provider configuration to continue recovery.");
        }
        var fresh = await ThroughProviderAsync(provider, () => provider.GetStatusAsync(ToOrder(row), cancellationToken));
        var before = row.State;
        Apply(row, fresh, now);
        if (row.State == "awaiting_deposit" && row.DepositTxId is null && now > row.ProviderExpiresAt + NoDepositGraceSeconds)
        {
            row.State = "expired";
            row.StateReason = "no_deposit_before_provider_expiry";
            Touch(row, now, stateChanged: true);
        }
        else if (row.State == "completed" && row.WalletSettledAt is null && now - row.StateChangedAt > CompletedWithoutSettlementSeconds)
        {
            // The one reserved reason in kernel-tables.json; this plugin is its first emitter (scope-lock.md records the asymmetry).
            row.State = "attention";
            row.Attention = true;
            row.AttentionReason = "provider_completed_without_wallet_settlement";
            Touch(row, now, stateChanged: true);
        }
        row.LastPolledAt = now;
        row.LastObservedAt = now;
        row.NextPollAt = now + PollIntervalSeconds(row);
        row.RecoveryRefreshRequired = false;
        await _store.UpdateAsync(row, cancellationToken);
        if (before != row.State)
        {
            _logger.LogInformation("swap.state swap={Swap} invoice={Invoice} {From}->{To}", row.Id, row.InvoiceId, before, row.State);
        }
    }

    // ---- BTCPay invoice events ----

    /// <summary>The invoice's Lightning side settled: stamp the rows aimed at that hash; siblings keep polling slowly.</summary>
    public async Task OnLightningPaymentAsync(string invoiceId, string paymentHash, CancellationToken cancellationToken)
    {
        var now = _clock();
        foreach (var row in await _store.ForInvoiceAsync(invoiceId, cancellationToken))
        {
            if (row.WalletSettledAt is not null || !string.Equals(row.PaymentHash, paymentHash, StringComparison.OrdinalIgnoreCase)) continue;
            var stamped = await MutateAsync(row.Id, r =>
            {
                if (r.WalletSettledAt is not null) return;
                r.WalletSettledAt = now;
                Touch(r, now, stateChanged: false);
            }, cancellationToken);
            _logger.LogInformation("swap.wallet_settled swap={Swap} invoice={Invoice} state={State}", stamped.Id, invoiceId, stamped.State);
        }
    }

    /// <summary>BTCPay re-minted the BOLT11 after a partial payment: stop offering swaps, keep polling the old orders.</summary>
    public async Task OnLightningRemintAsync(string invoiceId, CancellationToken cancellationToken)
    {
        var now = _clock();
        foreach (var row in await _store.ForInvoiceAsync(invoiceId, cancellationToken))
        {
            if (row.IsTerminal || row.PluginReason == PluginReasonReminted) continue;
            await MutateAsync(row.Id, r =>
            {
                if (r.PluginReason == PluginReasonReminted) return;
                r.PluginReason = PluginReasonReminted;
                Touch(r, now, stateChanged: false);
            }, cancellationToken);
        }
    }

    // ---- Provider calls ----

    /// <summary>
    /// One outbound provider call. A refusal for rate is named in the log; the failure
    /// itself travels on unchanged to the caller's own handling.
    /// </summary>
    private async Task<T> ThroughProviderAsync<T>(ISwapProvider provider, Func<Task<T>> operation)
    {
        try
        {
            return await operation();
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            LogProviderRateLimit(provider, e);
            throw;
        }
    }

    /// <summary>
    /// Say in the server log why a swap call was refused for rate, and until when. The payer
    /// only sees "try again"; the operator needs to know whether this plugin's own guard
    /// stopped the call or the provider answered 429.
    /// </summary>
    private void LogProviderRateLimit(ISwapProvider provider, Exception error)
    {
        if (SwapTransportFailures.Classify(error) != SwapTransportFailure.RateLimited) return;
        var denial = (error as SwapWeightBudgetException)?.Denial;
        var name = denial?.Provider ?? provider.Name;
        var path = denial?.Path ?? (error as FixedFloatApiException)?.Path ?? string.Empty;
        // The poller and every open checkout ask again within seconds: one line a minute
        // per cause says what is happening without burying the log.
        var cause = $"{name}:{path}:{denial?.Reason ?? "provider"}";
        var now = _clock();
        lock (_rateLimitLoggedAt)
        {
            if (_rateLimitLoggedAt.TryGetValue(cause, out var last) && now - last < RateLimitLogIntervalSeconds) return;
            _rateLimitLoggedAt[cause] = now;
        }
        if (denial is null)
        {
            _logger.LogWarning("swap.provider.rate_limited provider={Provider} path={Path} (the provider answered 429; new calls stand off until its wait is over)", name, path);
            return;
        }
        var detail = denial.Reason == SwapProviderWeightBudget.ReasonBackoff
            ? "refused locally: standing off after the provider's 429"
            : "refused locally: this process reached the per-minute limit it keeps for FixedFloat";
        if (denial.Used is null)
        {
            // A guard that counts nothing (every provider but FixedFloat) has no counts to name.
            _logger.LogWarning(
                "swap.provider.rate_limited provider={Provider} path={Path} reason={Reason} backoff_until={BackoffUntil} ({Detail})",
                name, path, denial.Reason, denial.BackoffUntil, detail);
            return;
        }
        _logger.LogWarning(
            "swap.provider.rate_limited provider={Provider} path={Path} reason={Reason} used={Used} gate={Gate} backoff_until={BackoffUntil} ({Detail})",
            name, path, denial.Reason, denial.Used, denial.Gate, denial.BackoffUntil, detail);
    }

    // ---- Writes ----

    /// <summary>
    /// A write that must land: reload the row, apply the change, save; a lost race (the
    /// poller or another worker wrote first) reloads and applies again on the newer row.
    /// </summary>
    private async Task<OpenReceiveSwap> MutateAsync(string id, Action<OpenReceiveSwap> mutate, CancellationToken cancellationToken)
    {
        for (var attempt = 1; ; attempt++)
        {
            var row = await _store.GetAsync(id, cancellationToken) ?? throw new InvalidOperationException($"swap {id} is gone");
            mutate(row);
            try
            {
                await _store.UpdateAsync(row, cancellationToken);
                return row;
            }
            catch (SwapConcurrencyException) when (attempt < MutateAttempts)
            {
            }
        }
    }

    /// <summary>An opportunistic write (a status refresh): losing the race is fine, the next poll re-reads the row.</summary>
    private async Task<bool> SaveAsync(OpenReceiveSwap row, CancellationToken cancellationToken)
    {
        try
        {
            await _store.UpdateAsync(row, cancellationToken);
            return true;
        }
        catch (SwapConcurrencyException)
        {
            return false;
        }
    }

    // ---- Mapping ----

    public static SwapOrder ToOrder(OpenReceiveSwap row) => new()
    {
        Provider = row.Provider,
        ProviderOrderId = row.ProviderOrderId,
        ProviderToken = row.ProviderToken,
        PayInAsset = row.PayInAsset,
        DepositAddress = row.DepositAddress,
        DepositMemo = row.DepositMemo,
        DepositAmount = row.DepositAmount,
        ExpiresAt = row.ProviderExpiresAt,
        State = row.State,
        DepositTxId = row.DepositTxId,
        PayoutTxId = row.PayoutTxId,
        RefundTxId = row.RefundTxId,
        Attention = row.Attention ? true : null,
        AttentionReason = row.AttentionReason,
        RefundReason = row.RefundReason,
        DepositReceivedAmount = row.DepositReceivedAmount,
        RefundAmount = row.RefundAmount,
        EmergencyRepeat = row.EmergencyRepeat ? true : null,
        Fee = row.FeeCurrency is not null && row.PayInFiat is not null && row.PayoutFiat is not null ? new SwapFee(row.FeeCurrency, row.PayInFiat, row.PayoutFiat) : null,
    };

    private static void Apply(OpenReceiveSwap row, SwapOrder order, long now)
    {
        var stateChanged = row.State != order.State;
        row.Provider = order.Provider;
        row.ProviderOrderId = order.ProviderOrderId;
        row.ProviderToken = order.ProviderToken;
        row.PayInAsset = order.PayInAsset;
        row.DepositAddress = order.DepositAddress;
        row.DepositMemo = order.DepositMemo ?? row.DepositMemo;
        row.DepositAmount = order.DepositAmount;
        row.ProviderExpiresAt = order.ExpiresAt;
        row.State = order.State;
        row.Attention = order.Attention ?? false;
        row.AttentionReason = order.AttentionReason;
        row.RefundReason = order.RefundReason ?? row.RefundReason;
        row.DepositTxId = order.DepositTxId ?? row.DepositTxId;
        row.PayoutTxId = order.PayoutTxId ?? row.PayoutTxId;
        row.RefundTxId = order.RefundTxId ?? row.RefundTxId;
        row.DepositReceivedAmount = order.DepositReceivedAmount ?? row.DepositReceivedAmount;
        row.RefundAmount = order.RefundAmount ?? row.RefundAmount;
        row.EmergencyRepeat = order.EmergencyRepeat ?? row.EmergencyRepeat;
        if (order.Fee is { } fee)
        {
            row.FeeCurrency = fee.Currency;
            row.PayInFiat = fee.PayInFiat;
            row.PayoutFiat = fee.PayoutFiat;
        }
        Touch(row, now, stateChanged);
    }

    private static void Touch(OpenReceiveSwap row, long now, bool stateChanged)
    {
        row.UpdatedAt = now;
        if (stateChanged) row.StateChangedAt = now;
    }

    private SwapCheckoutModel Model(OpenReceiveSwap row, SwapInvoiceContext? invoice) =>
        SwapCheckoutModel.From(row, _clock(), invoice?.ExpiresAt, invoice?.Status);
}

public sealed record SwapRecoveryPage(IReadOnlyList<SwapCheckoutModel> Attempts, string? NextCursor);
