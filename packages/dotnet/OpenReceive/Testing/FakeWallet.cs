using System.Globalization;
using System.Text.Json.Nodes;
using OpenReceive.Support;
using OpenReceive.Wallet;

namespace OpenReceive.Testing;

/// <summary>
/// An in-memory NWC wallet: the port of the JS testkit's TestkitReceiveClient, with the
/// fixtures pinned by docs/internal/testkit-contract.md — payment hashes are the mint counter
/// in 64 hex characters, invoices are <c>lnbcopenreceive000001</c> — so a shared browser suite
/// asserts the same strings against every engine. Hosts use it to test their hooks without a
/// wallet. Thread-safe.
/// </summary>
public sealed class FakeWallet : IReceiveNwcClient
{
    public const string WalletPubkey = "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff";
    public const string Relay = "wss://relay.test.openreceive.local";
    /// <summary>Never a real preimage; nothing verifies it.</summary>
    public const string Preimage = "1111111111111111111111111111111111111111111111111111111111111111";

    private readonly Func<long> _clock;
    private readonly int _defaultExpirySeconds;
    private readonly object _gate = new();
    private readonly Dictionary<string, JsonObject> _byHash = new(StringComparer.Ordinal);
    private readonly List<string> _order = new();
    private readonly Dictionary<string, Queue<object>> _scripts = new(StringComparer.Ordinal);
    private readonly List<Func<JsonObject, Task>> _subscribers = new();
    private int _counter;

    /// <param name="clock">Real clock by default: a fixed low clock would put every invoice past expiry plus grace.</param>
    public FakeWallet(Func<long>? clock = null, int defaultExpirySeconds = 600)
    {
        _clock = clock ?? Clocks.System;
        _defaultExpirySeconds = defaultExpirySeconds;
    }

    /// <summary>Methods advertised by the preflight; a test adds a spend method to see the boot refusal.</summary>
    public List<string> Methods { get; } = new() { "make_invoice", "list_transactions" };

    /// <summary>How many make_invoice calls were answered.</summary>
    public int MintCount
    {
        get
        {
            lock (_gate) return _counter;
        }
    }

    public Task<JsonObject> PreflightAsync(CancellationToken cancellationToken = default) => Task.FromResult(new JsonObject
    {
        ["wallet_pubkey"] = WalletPubkey,
        ["relays"] = Json.Strings(new[] { Relay }),
        ["methods"] = Json.Strings(Methods),
        ["encryption"] = Json.Strings(new[] { "nip04" }),
    });

    public Task<JsonNode?> MakeInvoiceAsync(JsonObject parameters, CancellationToken cancellationToken = default)
    {
        var amount = Money.BoundedMsats(Integers.Parse(parameters["amount"], "amount"));
        lock (_gate)
        {
            _counter++;
            var createdAt = _clock();
            // The requested expiry is HONOURED exactly: the swap path rejects a deviation over 60 s.
            var expiry = parameters["expiry"] is { } given ? Integers.Parse(given, "expiry") : _defaultExpirySeconds;
            var hash = _counter.ToString("x", CultureInfo.InvariantCulture).PadLeft(64, '0');
            var record = new JsonObject
            {
                ["type"] = "incoming",
                ["invoice"] = $"lnbcopenreceive{_counter:D6}",
                ["payment_hash"] = hash,
                ["amount"] = amount,
                ["created_at"] = createdAt,
                ["expires_at"] = createdAt + expiry,
                ["state"] = "pending",
                ["transaction_state"] = "pending",
            };
            if (Json.String(parameters["description"]) is { } description) record["description"] = description;
            _byHash[hash] = record;
            _order.Add(hash);
            return Task.FromResult<JsonNode?>(record.DeepClone());
        }
    }

    /// <summary>Settlement is read from HISTORY: unpaid rows are excluded unless asked for, so a pending invoice is simply absent.</summary>
    public Task<JsonNode?> ListTransactionsAsync(JsonObject parameters, CancellationToken cancellationToken = default)
    {
        if (Json.String(parameters["type"]) == "outgoing") return Task.FromResult<JsonNode?>(new JsonObject { ["transactions"] = new JsonArray() });
        var from = Json.Long(parameters["from"]);
        var until = Json.Long(parameters["until"]);
        var unpaid = Json.IsTrue(parameters["unpaid"]);
        var rows = new List<JsonObject>();
        lock (_gate)
        {
            foreach (var hash in _order)
            {
                var row = NextScripted(hash);
                if (row is Exception error) throw error;
                var record = row as JsonObject ?? _byHash[hash];
                var createdAt = Json.Long(record["created_at"]) ?? 0;
                if ((from is { } f && createdAt < f) || (until is { } u && createdAt > u)) continue;
                if (!unpaid && Json.String(record["transaction_state"]) != "settled") continue;
                rows.Add((JsonObject)record.DeepClone());
            }
        }
        rows.Sort((a, b) =>
        {
            var byTime = (Json.Long(b["created_at"]) ?? 0).CompareTo(Json.Long(a["created_at"]) ?? 0);
            return byTime != 0 ? byTime : string.CompareOrdinal(Json.String(b["payment_hash"]), Json.String(a["payment_hash"]));
        });
        var offset = (int)(Json.Long(parameters["offset"]) ?? 0);
        var limit = (int)(Json.Long(parameters["limit"]) ?? rows.Count);
        var page = rows.Skip(offset).Take(limit).Select(r => (JsonNode?)r).ToArray();
        return Task.FromResult<JsonNode?>(new JsonObject { ["transactions"] = new JsonArray(page) });
    }

    /// <summary>Registers the handler until the token is cancelled; <see cref="SettleInvoice"/> with notify delivers.</summary>
    public async Task SubscribeNotificationsAsync(Func<JsonObject, Task> handler, CancellationToken cancellationToken = default)
    {
        lock (_gate) _subscribers.Add(handler);
        try
        {
            await Task.Delay(Timeout.Infinite, cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            lock (_gate) _subscribers.Remove(handler);
        }
    }

    // ------------------------------------------------------------- controls

    public JsonObject SettleInvoice(string paymentHashOrInvoice, long? settledAt = null, string? preimage = null, bool notify = false)
    {
        var record = Mutate(paymentHashOrInvoice, r =>
        {
            r["state"] = "settled";
            r["transaction_state"] = "settled";
            r["settled_at"] = settledAt ?? _clock();
            r["preimage"] = preimage ?? Preimage;
        });
        if (notify) EmitNotification(new JsonObject { ["notification_type"] = "payment_received", ["notification"] = record.DeepClone() });
        return record;
    }

    public JsonObject ExpireInvoice(string paymentHashOrInvoice) => Mutate(paymentHashOrInvoice, r =>
    {
        r["state"] = "expired";
        r["transaction_state"] = "expired";
    });

    public JsonObject FailInvoice(string paymentHashOrInvoice) => Mutate(paymentHashOrInvoice, r =>
    {
        r["state"] = "failed";
        r["transaction_state"] = "failed";
    });

    /// <summary>
    /// Each subsequent history read of that invoice yields the next step (a state string, a
    /// literal transaction row merged over the stored one, or an exception to throw), then falls
    /// back to the stored state.
    /// </summary>
    public void ScriptTransactionSequence(string paymentHashOrInvoice, params object[] steps)
    {
        lock (_gate) _scripts[Resolve(paymentHashOrInvoice)] = new Queue<object>(steps);
    }

    /// <summary>Every stored invoice.</summary>
    public IReadOnlyList<JsonObject> ListInvoices()
    {
        lock (_gate) return _order.Select(h => (JsonObject)_byHash[h].DeepClone()).ToList();
    }

    /// <summary>Delivers only payment_received; a throwing handler never breaks the subscription.</summary>
    public void EmitNotification(JsonObject notification)
    {
        if (Json.String(notification["notification_type"]) != "payment_received") return;
        List<Func<JsonObject, Task>> handlers;
        lock (_gate) handlers = _subscribers.ToList();
        foreach (var handler in handlers)
        {
            try
            {
                handler((JsonObject)notification.DeepClone()).GetAwaiter().GetResult();
            }
            catch (Exception)
            {
                // The subscription outlives a failing handler, exactly like a real wallet would.
            }
        }
    }

    private string Resolve(string selector)
    {
        var lowered = selector.Trim().ToLowerInvariant();
        if (_byHash.ContainsKey(lowered)) return lowered;
        foreach (var hash in _order)
        {
            if (Json.String(_byHash[hash]["invoice"]) == selector) return hash;
        }
        throw new KeyNotFoundException("testkit invoice not found");
    }

    private JsonObject Mutate(string selector, Action<JsonObject> change)
    {
        lock (_gate)
        {
            var hash = Resolve(selector);
            change(_byHash[hash]);
            return (JsonObject)_byHash[hash].DeepClone();
        }
    }

    private object? NextScripted(string hash)
    {
        if (!_scripts.TryGetValue(hash, out var queue) || queue.Count == 0) return null;
        var step = queue.Dequeue();
        switch (step)
        {
            case Exception error:
                return error;
            case string state:
            {
                var row = (JsonObject)_byHash[hash].DeepClone();
                row["state"] = state;
                row["transaction_state"] = state;
                if (state == "settled" && row["settled_at"] is null)
                {
                    row["settled_at"] = _clock();
                    row["preimage"] = Preimage;
                }
                return row;
            }
            case JsonObject overlay:
            {
                var row = (JsonObject)_byHash[hash].DeepClone();
                foreach (var (key, value) in overlay) row[key] = value?.DeepClone();
                return row;
            }
            default:
                return null;
        }
    }
}
