using OpenReceive.Generated;
using OpenReceive.Swaps;
using OpenReceive.Support;

namespace OpenReceive.Testing;

/// <summary>
/// An in-memory swap provider: the port of the JS testkit's TestkitSwapProvider
/// (docs/internal/testkit-contract.md) — same deposit addresses per NETWORK, same
/// <c>testkit-swap-N</c> order ids, same "1.05" pay amount — so one browser suite drives every
/// stack. A configured swap provider converts USDT, USDC, SOL and ETH payments to BTC over
/// Lightning in the merchant's wallet; this fake stands in for it in host tests.
/// </summary>
public sealed class FakeSwapProvider : ISwapProvider
{
    /// <summary>One address per NETWORK, not per asset — exactly the ambiguity the deposit panel's warning is about.</summary>
    public static readonly IReadOnlyDictionary<string, string> NetworkDepositAddress = new Dictionary<string, string>
    {
        ["TRX"] = "T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb",
        ["SOL"] = "So11111111111111111111111111111111111111112",
        ["ETH"] = "0x1111111111111111111111111111111111111111",
    };
    public const string PayAmount = "1.05";
    /// <summary>The shadow invoice must outlive the provider order; the service takes this as a FLOOR.</summary>
    public const int DefaultInvoiceExpirySeconds = 1_800;
    public const int DepositExpirySeconds = 900;
    private static readonly string[] ProgressOrder = { "creating_provider_order", "awaiting_deposit", "confirming", "exchanging", "paying_invoice", "completed" };

    private sealed class Entry
    {
        public required SwapOrder Order;
        public List<string> Steps = new();
        public int Next;
        public string? AttentionReason;
    }

    private readonly Func<long> _clock;
    private readonly object _gate = new();
    private readonly Dictionary<string, Entry> _orders = new(StringComparer.Ordinal);
    private readonly Dictionary<string, (List<string> Steps, string? AttentionReason)> _pending = new(StringComparer.Ordinal);
    private readonly Dictionary<string, string> _payAmountOverrides = new(StringComparer.Ordinal);
    private Exception? _nextCreateError;
    private readonly List<(string ProviderOrderId, string RefundAddress)> _refundCalls = new();

    public FakeSwapProvider(string providerName = "fixedfloat", Func<long>? clock = null)
    {
        Name = providerName;
        _clock = clock ?? Clocks.System;
    }

    public string Name { get; }
    public int InvoiceExpirySeconds => DefaultInvoiceExpirySeconds;
    public int CreateCalls { get; private set; }
    public int QuoteCalls { get; private set; }
    public int StatusCalls { get; private set; }

    public IReadOnlyList<(string ProviderOrderId, string RefundAddress)> RefundCalls
    {
        get
        {
            lock (_gate) return _refundCalls.ToList();
        }
    }

    public void AttachSwapCache(TransientSwapCache cache) { }
    public void AttachWeightBudget(ISwapWeightBudget budget) { }
    public void AttachApiRequestLogger(Action<SwapProviderApiRequestLog> log) { }
    public void AttachApiResponseLogger(Action<SwapProviderApiResponseLog> log) { }

    public Task<IReadOnlySet<string>> SupportedPayInAssetsAsync(CancellationToken cancellationToken) =>
        Task.FromResult<IReadOnlySet<string>>(OpenReceiveTables.SwapPayInAssets.ToHashSet(StringComparer.Ordinal));

    public Task<IReadOnlyList<SwapProviderAsset>> PayInAssetCatalogAsync(CancellationToken cancellationToken) =>
        Task.FromResult<IReadOnlyList<SwapProviderAsset>>(OpenReceiveTables.SwapPayInAssets
            .Select(asset => new SwapProviderAsset { PayAsset = asset, Available = true, MinimumPayAmount = "1", MaximumPayAmount = "5000" })
            .ToList());

    public Task<SwapQuote> QuoteAsync(SwapQuoteInput input, CancellationToken cancellationToken)
    {
        lock (_gate)
        {
            QuoteCalls++;
            return Task.FromResult(new SwapQuote
            {
                PayAmount = _payAmountOverrides.GetValueOrDefault(input.PayInAsset, PayAmount),
                PayAsset = input.PayInAsset,
                Available = true,
                Provider = Name,
                MinimumPayAmount = "1",
                MaximumPayAmount = "5000",
            });
        }
    }

    public Task<SwapOrder> CreateSwapAsync(CreateSwapInput input, CancellationToken cancellationToken)
    {
        lock (_gate)
        {
            if (_nextCreateError is { } error)
            {
                _nextCreateError = null;
                throw error;
            }
            CreateCalls++;
            var id = $"testkit-swap-{CreateCalls}";
            var order = new SwapOrder
            {
                Provider = Name,
                ProviderOrderId = id,
                ProviderToken = $"testkit-token-{CreateCalls}",
                PayInAsset = input.PayInAsset,
                DepositAddress = NetworkDepositAddress[OpenReceiveTables.SwapAssetInfo[input.PayInAsset].Network],
                DepositAmount = _payAmountOverrides.GetValueOrDefault(input.PayInAsset, PayAmount),
                ExpiresAt = _clock() + DepositExpirySeconds,
                State = "awaiting_deposit",
            };
            var armed = _pending.Remove(input.PayInAsset, out var pending) ? pending : (new List<string>(), null);
            _orders[id] = new Entry { Order = order, Steps = armed.Item1, AttentionReason = armed.Item2 };
            return Task.FromResult(order);
        }
    }

    /// <summary>One scripted step per poll, then hold on the last state.</summary>
    public Task<SwapOrder> GetStatusAsync(SwapOrder order, CancellationToken cancellationToken)
    {
        lock (_gate)
        {
            StatusCalls++;
            if (!_orders.TryGetValue(order.ProviderOrderId, out var entry)) return Task.FromResult(order);
            if (entry.Next < entry.Steps.Count)
            {
                entry.Order = ApplyState(entry.Order, entry.Steps[entry.Next], entry.AttentionReason);
                entry.Next++;
            }
            return Task.FromResult(entry.Order);
        }
    }

    public Task RequestRefundAsync(SwapOrder order, string refundAddress, CancellationToken cancellationToken)
    {
        lock (_gate)
        {
            _refundCalls.Add((order.ProviderOrderId, refundAddress));
            if (_orders.TryGetValue(order.ProviderOrderId, out var entry)) entry.Order = ApplyState(entry.Order, "refund_pending", null);
        }
        return Task.CompletedTask;
    }

    // ------------------------------------------------------------- controls

    /// <summary>Queue states for attempts of an asset, and arm the asset so an attempt created later gets them too.</summary>
    public void Script(string payInAsset, IReadOnlyList<string> states, string? attentionReason = null)
    {
        if (states.Count == 0) throw new ArgumentException("swap script must include at least one state");
        lock (_gate)
        {
            foreach (var entry in _orders.Values.Where(e => e.Order.PayInAsset == payInAsset))
            {
                entry.Steps = states.ToList();
                entry.Next = 0;
                entry.AttentionReason = attentionReason;
            }
            _pending[payInAsset] = (states.ToList(), attentionReason);
        }
    }

    /// <summary><c>refund_required</c> and <c>attention</c> land IMMEDIATELY: they are the states a test jumps to.</summary>
    public void Force(string payInAsset, string state, string? attentionReason = null)
    {
        lock (_gate)
        {
            foreach (var entry in _orders.Values.Where(e => e.Order.PayInAsset == payInAsset))
            {
                entry.Steps = new List<string>();
                entry.Next = 0;
                entry.AttentionReason = attentionReason;
                entry.Order = ApplyState(entry.Order, state, attentionReason);
            }
            _pending[payInAsset] = (new List<string> { state }, attentionReason);
        }
    }

    public void ForceRefundRequired(string payInAsset) => Force(payInAsset, "refund_required");

    public void ForceAttention(string payInAsset, string reason = "provider_reported_emergency") => Force(payInAsset, "attention", reason);

    public void ForceCreateError(Exception? error = null)
    {
        lock (_gate) _nextCreateError = error ?? new InvalidOperationException("testkit swap create failure");
    }

    public void SetPayAmount(string payInAsset, string payAmount)
    {
        lock (_gate) _payAmountOverrides[payInAsset] = payAmount;
    }

    private static SwapOrder ApplyState(SwapOrder order, string state, string? attentionReason)
    {
        var next = order with { State = state };
        var stateIndex = Array.IndexOf(ProgressOrder, state);
        if (stateIndex >= Array.IndexOf(ProgressOrder, "confirming")) next = next with { DepositTxId = "testkit-deposit-tx" };
        if (state == "completed") next = next with { PayoutTxId = "testkit-payout-tx" };
        if (state == "refunded") next = next with { RefundTxId = "testkit-refund-tx" };
        if (state == "attention")
        {
            next = next with { Attention = true };
            if (attentionReason is not null) next = next with { AttentionReason = attentionReason };
        }
        return next;
    }
}
