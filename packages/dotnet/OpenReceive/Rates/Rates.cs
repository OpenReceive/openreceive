using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using OpenReceive.Support;

namespace OpenReceive.Rates;

/// <summary>The service's price contract: one decimal price string for one uppercase ISO 4217 currency.</summary>
public interface IPriceProvider
{
    string Source { get; }

    /// <summary>Throws <see cref="ArgumentException"/> for an unsupported currency, <see cref="PriceFeedException"/> when a live feed cannot serve.</summary>
    Task<string> BtcFiatPriceAsync(string currency, CancellationToken cancellationToken = default);
}

/// <summary>A live price feed could not serve a usable rate (network, HTTP status, fail-closed refresh window).</summary>
public sealed class PriceFeedException(string message, Exception? inner = null) : Exception(message, inner);

/// <summary>
/// The built-in BTC price feed: static provider plus cached live feed with primary/fallback
/// failover. Constants mirror spec/data/rates/price-sources.json and the other engines.
/// </summary>
public static partial class Rates
{
    public const int PriceFeedCacheSeconds = 60;
    public const int InvoiceQuoteTtlSeconds = 600;
    /// <summary>A cache stamp this far in the future means the clock stepped backwards: stale.</summary>
    public const int PriceFeedClockSkewSeconds = 5;
    public const int PriceFeedPrimaryTimeoutMs = 5000;
    /// <summary>The fallback feed's total budget (request and body), as in JS: without one a slow fallback holds every fiat quote open.</summary>
    public const int PriceFeedFallbackTimeoutMs = 10_000;
    public const string StaticPriceSourceId = "static_mock";
    public const string StaticBtcUsdPrice = "50000.00";
    /// <summary>A second static currency, so every store's tests can price an order that is not in US dollars.</summary>
    public const string StaticBtcAudPrice = "80000.00";
    public const string PriceFeedVsCurrencies = "usd,aed,ars,aud,bdt,bhd,bmd,brl,cad,chf,clp,cny,czk,dkk,eur,gbp,gel,hkd,huf,idr,ils,inr,jpy,krw,kwd,lkr,mmk,mxn,myr,ngn,nok,nzd,php,pkr,pln,rub,sar,sek,sgd,thb,try,twd,uah,vnd,zar";
    public const string SimplePriceBaseUrl = "https://api.coingecko.com/api/v3/simple/price";
    public const string PrimaryPriceFeedUrl = SimplePriceBaseUrl + "?ids=bitcoin&vs_currencies=" + PriceFeedVsCurrencies;
    public const string FallbackPriceFeedUrl = "https://openreceive.org/api/v3/simple/price?ids=bitcoin&vs_currencies=" + PriceFeedVsCurrencies;
    public const string PriceFeedPrimaryUrlEnv = "OPENRECEIVE_PRICE_FEED_PRIMARY_URL";
    public const string PriceFeedFallbackUrlEnv = "OPENRECEIVE_PRICE_FEED_FALLBACK_URL";

    [GeneratedRegex("^[A-Z]{3}$")]
    private static partial Regex UpperCurrency();

    [GeneratedRegex("^[a-z]{3}$")]
    private static partial Regex LowerCurrency();

    private static readonly HashSet<string> QuotedFiatCurrencies = new(PriceFeedVsCurrencies.Split(','), StringComparer.Ordinal);

    /// <summary>Whether the built-in live price feeds quote Bitcoin in this fiat currency (any case).</summary>
    public static bool IsQuotedFiatCurrency(string currency) => QuotedFiatCurrencies.Contains(currency.Trim().ToLowerInvariant());

    /// <summary>The payer-facing refusal for an amount in a currency the live feeds never quote.</summary>
    public static string UnquotedFiatCurrencyMessage(string currency) =>
        $"The price feeds do not quote {currency}, so OpenReceive cannot price an amount in it. Supported currencies: https://openreceive.org/guides/currencies";

    public static string NormalizeFiatCurrency(string? currency)
    {
        if (currency is null || !UpperCurrency().IsMatch(currency)) throw new ArgumentException("fiat.currency must be an ISO 4217 uppercase code");
        return currency.ToLowerInvariant();
    }

    public static string StaticBtcFiatPrice(string currency) => NormalizeFiatCurrency(currency) switch
    {
        "usd" => StaticBtcUsdPrice,
        "aud" => StaticBtcAudPrice,
        _ => throw new ArgumentException($"unsupported static fiat currency: {currency}"),
    };

    /// <summary>Strict select: every requested currency must be present and well formed.</summary>
    public static IReadOnlyDictionary<string, string> ParseSimplePriceResponse(JsonNode? response, IEnumerable<string> currencies)
    {
        var bitcoin = RequireBitcoin(response);
        var rates = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var currency in currencies)
        {
            var key = NormalizeFiatCurrency(currency);
            rates[key] = NormalizeBtcFiatRate(bitcoin[key], $"bitcoin.{key}");
        }
        return rates;
    }

    /// <summary>Tolerant parse for caching the whole feed: keeps every well-formed currency, raises only when nothing is usable.</summary>
    public static IReadOnlyDictionary<string, string> ParseAvailableSimplePriceResponse(JsonNode? response)
    {
        var bitcoin = RequireBitcoin(response);
        var rates = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var (key, value) in bitcoin)
        {
            var rateKey = key.ToLowerInvariant();
            if (!LowerCurrency().IsMatch(rateKey)) continue;
            try
            {
                rates[rateKey] = NormalizeBtcFiatRate(value, $"bitcoin.{key}");
            }
            catch (ArgumentException)
            {
                // Skip a currency the upstream returned in an unusable form.
            }
        }
        if (rates.Count == 0) throw new ArgumentException("price response contained no usable BTC fiat rates");
        return rates;
    }

    /// <summary>
    /// A JSON number or decimal string as a plain decimal string. A number is expanded from
    /// its own JSON text, exponent included, and never read as a double.
    /// </summary>
    public static string NormalizeBtcFiatRate(JsonNode? value, string field)
    {
        if (value is JsonValue v)
        {
            if (v.GetValueKind() == JsonValueKind.Number)
            {
                var exact = Money.ParseJsonNumber(v.ToJsonString());
                if (!exact.IsPositive) throw new ArgumentException($"{field} must be a positive number");
                var text = exact.ToString();
                Money.Decimal(text, field);
                return text;
            }
            if (v.GetValueKind() == JsonValueKind.String)
            {
                var text = v.GetValue<string>();
                if (text.Length > Money.MaxDecimalLength) throw new ArgumentException($"{field} is longer than {Money.MaxDecimalLength} characters");
                Money.Decimal(text, field);
                return text;
            }
        }
        throw new ArgumentException($"{field} must be a number or decimal string");
    }

    /// <summary>Non-empty URL overrides from the well-known env names.</summary>
    public static (string? PrimaryUrl, string? FallbackUrl) ReadPriceFeedUrlOverrides(IReadOnlyDictionary<string, string?> env)
    {
        static string? Presence(string? value) => string.IsNullOrWhiteSpace(value) ? null : value.Trim();
        return (Presence(env.GetValueOrDefault(PriceFeedPrimaryUrlEnv)), Presence(env.GetValueOrDefault(PriceFeedFallbackUrlEnv)));
    }

    public static CachedPriceFeed CreateCachedLivePriceFeed(
        IReadOnlyList<string> currencies,
        HttpClient? http = null,
        Func<long>? clock = null,
        int? cacheSeconds = null,
        string? primaryUrl = null,
        string? fallbackUrl = null,
        int? primaryTimeoutMs = null,
        int? fallbackTimeoutMs = null)
    {
        primaryUrl ??= PrimaryPriceFeedUrl;
        fallbackUrl ??= FallbackPriceFeedUrl;
        // The client the engine itself reads prices with: one shared client that follows no
        // redirect, instead of a new redirect-following one for each feed built without a client.
        http ??= Server.Service.SharedHttp;
        return new CachedPriceFeed(
            currencies,
            new HttpSimplePriceProvider(primaryUrl, "primary", http, primaryTimeoutMs ?? PriceFeedPrimaryTimeoutMs),
            new HttpSimplePriceProvider(fallbackUrl, "fallback", http, fallbackTimeoutMs ?? PriceFeedFallbackTimeoutMs),
            cacheSeconds,
            clock);
    }

    /// <summary>A short, secret-free cache key for a pair of feed URLs.</summary>
    public static string FeedKey(string primaryUrl, string fallbackUrl) =>
        "openreceive:price_feed:" + Convert.ToHexStringLower(SHA1.HashData(Encoding.UTF8.GetBytes($"{primaryUrl}\n{fallbackUrl}")))[..16];

    private static JsonObject RequireBitcoin(JsonNode? response)
    {
        if (response is not JsonObject record) throw new ArgumentException("price response must be an object.");
        if (record["bitcoin"] is not JsonObject bitcoin) throw new ArgumentException("bitcoin must be an object.");
        return bitcoin;
    }
}

/// <summary>Serves the fixed static_mock table (BTC/USD 50000.00, BTC/AUD 80000.00): tests, docs, the testkit demo mode.</summary>
public sealed class StaticPriceProvider : IPriceProvider
{
    public string Source => Rates.StaticPriceSourceId;

    public Task<string> BtcFiatPriceAsync(string currency, CancellationToken cancellationToken = default) =>
        Task.FromResult(Rates.StaticBtcFiatPrice(currency));
}

/// <summary>
/// Fetches a Simple Price compatible endpoint. With <c>timeoutMs</c> the whole exchange (the
/// request and reading the body) fails within it, so the caller can fall through; both feeds
/// <see cref="Rates.CreateCachedLivePriceFeed"/> builds carry one.
/// </summary>
public sealed class HttpSimplePriceProvider(string url, string source, HttpClient http, int? timeoutMs = null)
{
    /// <summary>Most bytes read of a feed's answer; a longer one is a failed fetch.</summary>
    public const int MaxBodyBytes = 1 << 20;

    public string Url { get; } = url;
    public string Source { get; } = source;
    public int? TimeoutMs { get; } = timeoutMs;

    public async Task<IReadOnlyDictionary<string, string>> AllBtcFiatRatesAsync(CancellationToken cancellationToken)
    {
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        if (TimeoutMs is { } ms) cts.CancelAfter(ms);
        string body;
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, Url);
            request.Headers.Accept.ParseAdd("application/json");
            using var response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cts.Token).ConfigureAwait(false);
            var status = (int)response.StatusCode;
            if (status < 200 || status > 299) throw new PriceFeedException($"price source {Source} returned HTTP {status}");
            body = await BoundedBody.ReadTextAsync(response, MaxBodyBytes, cts.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException e) when (!cancellationToken.IsCancellationRequested)
        {
            throw new PriceFeedException($"price source {Source} did not respond within {TimeoutMs}ms", e);
        }
        catch (HttpRequestException e)
        {
            throw new PriceFeedException($"price source {Source} request failed: {e.Message}", e);
        }
        JsonNode? parsed;
        try
        {
            parsed = JsonNode.Parse(body);
        }
        catch (JsonException e)
        {
            throw new PriceFeedException($"price source {Source} returned invalid JSON", e);
        }
        return Rates.ParseAvailableSimplePriceResponse(parsed);
    }
}

/// <summary>
/// BTC fiat rates from a process-local cache, refreshing from the primary feed first and
/// the fallback second (the JS CachedPriceFeed state machine): fresh entries serve for
/// cacheSeconds; a refresh failure fails closed for cacheSeconds unless a still-quotable
/// observation (younger than the invoice quote TTL) is in hand. Concurrent readers join
/// one in-flight refresh.
/// </summary>
public sealed class CachedPriceFeed : IPriceProvider
{
    private sealed record Entry(IReadOnlyDictionary<string, string> Rates, string Source, long FetchedAt);

    private readonly HttpSimplePriceProvider _primary;
    private readonly HttpSimplePriceProvider _fallback;
    private readonly int _cacheSeconds;
    private readonly Func<long> _clock;
    private readonly object _gate = new();
    private Entry? _entry;
    private long? _refreshFailedAt;
    private string? _refreshError;
    private Task<Entry>? _inFlight;

    public CachedPriceFeed(IReadOnlyList<string> currencies, HttpSimplePriceProvider primary, HttpSimplePriceProvider fallback, int? cacheSeconds = null, Func<long>? clock = null)
    {
        if (currencies.Count == 0) throw new ArgumentException("CachedPriceFeed requires at least one currency");
        var seconds = cacheSeconds ?? Rates.PriceFeedCacheSeconds;
        if (seconds <= 0) throw new ArgumentException("CachedPriceFeed cacheSeconds must be a positive integer");
        if (seconds > Rates.InvoiceQuoteTtlSeconds) throw new ArgumentException($"CachedPriceFeed cacheSeconds must not exceed the {Rates.InvoiceQuoteTtlSeconds}s invoice quote TTL");
        _primary = primary;
        _fallback = fallback;
        _cacheSeconds = seconds;
        _clock = clock ?? Clocks.System;
    }

    public string Source => _entry?.Source ?? "primary";

    internal HttpSimplePriceProvider Primary => _primary;

    internal HttpSimplePriceProvider Fallback => _fallback;

    public async Task<string> BtcFiatPriceAsync(string currency, CancellationToken cancellationToken = default)
    {
        var key = Rates.NormalizeFiatCurrency(currency);
        var entry = await ReadOrRefreshAsync(cancellationToken).ConfigureAwait(false);
        return entry.Rates.TryGetValue(key, out var rate) ? rate : throw new ArgumentException($"bitcoin.{key} must be a number or decimal string");
    }

    /// <summary>Forces a live refresh for explicit operational probes; throws if both feeds fail.</summary>
    public async Task<(string Source, IReadOnlyDictionary<string, string> Rates)> HealthCheckAsync(CancellationToken cancellationToken = default)
    {
        var entry = await RefreshAsync(_clock(), cancellationToken).ConfigureAwait(false);
        return (entry.Source, entry.Rates);
    }

    private Task<Entry> ReadOrRefreshAsync(CancellationToken cancellationToken)
    {
        var now = _clock();
        lock (_gate)
        {
            var age = _entry is null ? null : StampAge(_entry.FetchedAt, now);
            if (_entry is not null && age is { } fresh && fresh < _cacheSeconds) return Task.FromResult(_entry);
            // Stale-while-revalidate is bounded by the invoice quote TTL.
            var quotable = age is { } a && a < Rates.InvoiceQuoteTtlSeconds ? _entry : null;
            if (_refreshFailedAt is { } failedAt && IsRecent(failedAt, now))
            {
                if (quotable is not null) return Task.FromResult(quotable);
                var message = $"price feed refresh already failed within {_cacheSeconds}s";
                if (!string.IsNullOrEmpty(_refreshError)) message += $": {_refreshError}";
                throw new PriceFeedException(message);
            }
            if (_inFlight is not null) return _inFlight;
            var refresh = RefreshAsync(now, CancellationToken.None);
            if (!refresh.IsCompleted) _inFlight = refresh;
            return refresh;
        }
    }

    private async Task<Entry> RefreshAsync(long now, CancellationToken cancellationToken)
    {
        var failures = new List<string>();
        try
        {
            foreach (var provider in new[] { _primary, _fallback })
            {
                try
                {
                    var rates = await provider.AllBtcFiatRatesAsync(cancellationToken).ConfigureAwait(false);
                    var entry = new Entry(rates, provider.Source, now);
                    lock (_gate)
                    {
                        _entry = entry;
                        _refreshFailedAt = null;
                        _refreshError = null;
                    }
                    return entry;
                }
                catch (Exception e) when (e is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
                {
                    failures.Add($"{provider.Source}: {e.Message}");
                }
            }
            var message = "all price feeds failed: " + string.Join("; ", failures);
            lock (_gate)
            {
                _refreshFailedAt = now;
                _refreshError = message;
            }
            throw new PriceFeedException(message);
        }
        finally
        {
            lock (_gate) _inFlight = null;
        }
    }

    private bool IsRecent(long timestamp, long now) => StampAge(timestamp, now) is { } age && age < _cacheSeconds;

    private static long? StampAge(long timestamp, long now)
    {
        var age = now - timestamp;
        if (age < -Rates.PriceFeedClockSkewSeconds) return null;
        return Math.Max(age, 0);
    }
}
