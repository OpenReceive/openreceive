using System.Collections.Concurrent;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Logging;
using OpenReceive.Generated;
using OpenReceive.Nwc;
using OpenReceive.Rates;
using OpenReceive.Support;
using OpenReceive.Swaps;
using OpenReceive.Wallet;

namespace OpenReceive.Server;

/// <summary>Everything a <see cref="Service"/> is built from, beyond its wallet client.</summary>
public sealed class ServiceOptions
{
    /// <summary>Null (the default) uses the built-in cached live feed; set <see cref="DisablePrices"/> to run without rates.</summary>
    public IPriceProvider? PriceProvider { get; set; }
    public bool DisablePrices { get; set; }
    /// <summary>Null (the default) builds FixedFloat-compatible providers from LSC_URI_PRIMARY / LSC_URI_BACKUP; an explicit list (possibly empty) overrides.</summary>
    public IReadOnlyList<ISwapProvider>? SwapProviders { get; set; }
    public IReadOnlyList<string> PriceCurrencies { get; set; } = new[] { "USD" };
    public Func<long>? Clock { get; set; }
    public bool AllowSpendCapableWallet { get; set; }
    /// <summary>NWC_URI, LSC_URI_*, OPENRECEIVE_* settings. Null reads the process environment.</summary>
    public IReadOnlyDictionary<string, string?>? Environment { get; set; }
    public ILogger? Logger { get; set; }
    /// <summary>
    /// Used by the price feed and the swap providers; a shared client by default. Give it a
    /// handler with <c>AllowAutoRedirect = false</c>: a followed redirect repeats a signed swap
    /// provider call, key and signature included, to whatever address the answer names.
    /// </summary>
    public HttpClient? Http { get; set; }
    /// <summary>When set, the wallet's info event is remembered here across instances (see <see cref="CachedWalletInfo"/>).</summary>
    public ISharedCache? WalletInfoCache { get; set; }
    public TimeSpan WalletInfoCacheTtl { get; set; } = CachedWalletInfo.DefaultTtl;
}

/// <summary>
/// The storage-agnostic receive checkout service (the PHP and Ruby Service twin): prepare and
/// create checkout, the wallet reconcile page, swap quote/create/status/refund, rates, and
/// the boot-time receive-only wallet preflight. It never touches the host database;
/// <see cref="RequestHandler"/> and <see cref="Engine"/> bind it to hosts. The service owns its
/// wallet client: disposing the service disposes the client and closes its relay sockets.
/// </summary>
public sealed partial class Service : IAsyncDisposable
{
    public const int PageLimit = OpenReceiveTables.TransactionPageLimit;
    /// <summary>Upper bound on wallet history pages per scan.</summary>
    public const int MaxPages = 10_000;
    public const int InvoiceExpirySeconds = 600;
    /// <summary>Maximum seconds the wallet's returned expiry may deviate from the requested expiry before a REQUIRED expiry fails closed.</summary>
    public const int InvoiceExpiryToleranceSeconds = 60;
    public const string SpendOverrideEnv = "OPENRECEIVE_ALLOW_SPEND_CAPABLE_NWC";
    public const string SwapProviderRefusedMessage = "The swap provider refused this request.";
    public const string SwapProviderRateLimitedMessage = "The swap provider is rate limited. Please try again shortly.";
    public const string SwapProviderUnreachableMessage = "The swap provider is temporarily unreachable. Please try again shortly.";
    public const int SwapProviderRateLimitLogIntervalSeconds = 60;

    // The swap provider's key and signature must not follow a redirect.
    internal static readonly HttpClient SharedHttp = new(new SocketsHttpHandler { AllowAutoRedirect = false });

    [GeneratedRegex("^[0-9a-f]{64}$")]
    private static partial Regex LowerHex64();

    [GeneratedRegex("^[A-Z]{3}$")]
    private static partial Regex UpperCurrency();

    private readonly IPriceProvider? _priceProvider;
    private readonly Func<long> _clock;
    private readonly ILogger? _logger;
    private readonly ConcurrentDictionary<string, long> _rateLimitLogTimes = new(StringComparer.Ordinal);
    private int _disposed;

    public IReceiveNwcClient NwcClient { get; }
    public IReadOnlyList<string> PriceCurrencies { get; }
    public IReadOnlyList<ISwapProvider> SwapProviders { get; }
    /// <summary>The preflight's capability summary; never contains the connection secret.</summary>
    public WalletCapabilitySummary? WalletSummary { get; private set; }

    private Service(IReceiveNwcClient client, ServiceOptions options, IReadOnlyDictionary<string, string?> env)
    {
        NwcClient = client;
        _clock = options.Clock ?? Clocks.System;
        _logger = options.Logger;
        PriceCurrencies = (options.PriceCurrencies.Count == 0 ? new[] { "USD" } : options.PriceCurrencies).Select(c => c.Trim().ToUpperInvariant()).ToArray();
        var http = options.Http ?? SharedHttp;
        if (!options.DisablePrices)
        {
            _priceProvider = options.PriceProvider ?? DefaultPriceProvider(env, http);
        }
        SwapProviders = options.SwapProviders ?? ProvidersFromEnvironment(env, http, _clock, _logger);
        AttachSwapProviderRuntime();
    }

    /// <summary>Builds the service and runs the fail-closed receive-only preflight.</summary>
    public static async Task<Service> CreateAsync(IReceiveNwcClient client, ServiceOptions? options = null, CancellationToken cancellationToken = default)
    {
        options ??= new ServiceOptions();
        var env = options.Environment ?? ProcessEnvironment();
        var service = new Service(client, options, env);
        // The override relaxes only the spend refusal: receive-readiness and encryption are still enforced.
        await service.WalletPreflightAsync(options.AllowSpendCapableWallet || service.SpendOverrideFromEnv(env), cancellationToken).ConfigureAwait(false);
        return service;
    }

    /// <summary>The quickstart: NWC_URI (and LSC_URI_*, OPENRECEIVE_*) from the environment, the bundled relay transport, live prices.</summary>
    public static async Task<Service> FromEnvironmentAsync(ServiceOptions? options = null, CancellationToken cancellationToken = default)
    {
        options ??= new ServiceOptions();
        var env = options.Environment ?? ProcessEnvironment();
        options.Environment = env;
        IReceiveNwcClient client = ConnectFromEnvironment(env, options.Logger);
        if (options.WalletInfoCache is { } cache)
        {
            client = new CachedWalletInfo(client, cache, CachedWalletInfo.KeyFor(env["NWC_URI"]!), options.WalletInfoCacheTtl, options.Logger);
        }
        try
        {
            return await CreateAsync(client, options, cancellationToken).ConfigureAwait(false);
        }
        catch
        {
            // No service took the client: close its relay sockets here.
            await WalletClients.DisposeAsync(client).ConfigureAwait(false);
            throw;
        }
    }

    /// <summary>The relay client for NWC_URI, or a ConfigurationException that never quotes the code.</summary>
    public static NwcReceiveClient ConnectFromEnvironment(IReadOnlyDictionary<string, string?> env, ILogger? logger = null)
    {
        var connection = env.GetValueOrDefault("NWC_URI")?.Trim() ?? "";
        if (connection.Length == 0)
        {
            throw new ConfigurationException(
                "OpenReceive needs a receive-only NWC code to receive payments.\n"
                + "Set NWC_URI to your receive-only Nostr Wallet Connect connection string.\n"
                + $"Get one here: {NwcUri.CodeHelpUrl}");
        }
        try
        {
            return NwcReceiveClient.Connect(connection, logger);
        }
        catch (NwcUriParseException e)
        {
            throw new ConfigurationException(
                $"NWC_URI is set, but it is not a valid NWC code.\nReason: {e.Message}\nGet a receive-only NWC code here: {NwcUri.CodeHelpUrl}");
        }
    }

    public static IReadOnlyDictionary<string, string?> ProcessEnvironment()
    {
        var env = new Dictionary<string, string?>(StringComparer.Ordinal);
        foreach (System.Collections.DictionaryEntry entry in System.Environment.GetEnvironmentVariables())
        {
            env[(string)entry.Key] = entry.Value as string;
        }
        return env;
    }

    public long Now() => _clock();

    public Func<long> Clock => _clock;

    /// <summary>Disposes the wallet client (its relay sockets). Safe to call more than once.</summary>
    public ValueTask DisposeAsync() =>
        Interlocked.Exchange(ref _disposed, 1) == 1 ? ValueTask.CompletedTask : WalletClients.DisposeAsync(NwcClient);

    public async Task<JsonObject> PrepareCheckoutAsync(JsonObject input, CancellationToken cancellationToken = default)
    {
        var (amountMsats, fiatQuote) = await ValidatingInput(() => ResolveAmountAsync(RequiredKey(input, "amount"), cancellationToken)).ConfigureAwait(false);
        return new JsonObject
        {
            ["amount_msats"] = amountMsats,
            ["fiat_quote"] = fiatQuote,
            ["payment_methods"] = await ListSwapOptionsAsync(amountMsats, cancellationToken).ConfigureAwait(false),
        };
    }

    /// <summary>
    /// Amount-aware swap pay-in options for the shared browser widget: exactly one live
    /// provider's catalog (primary when healthy, otherwise the first backup that answers)
    /// over the full asset list with amount-vs-limit availability.
    /// </summary>
    public async Task<JsonArray> ListSwapOptionsAsync(long amountMsats, CancellationToken cancellationToken = default)
    {
        var options = new JsonArray();
        if (SwapProviders.Count == 0) return options;
        var normalized = NormalizeSwapAmountMsats(amountMsats);
        var catalog = await ResolveSwapProviderCatalogAsync(cancellationToken).ConfigureAwait(false);
        // Providers ARE configured, so an empty catalog means every one failed its fetch — an outage, not a gap.
        var unreachable = catalog.Count == 0;
        foreach (var asset in SwapAssets.List())
        {
            // An asset the catalog does not list has no entry. GetValueOrDefault would hand over
            // an empty pair that reads as an entry, and the option would fail on it.
            (SwapProviderAsset Asset, string Provider)? entry = catalog.TryGetValue(asset.PayInAsset, out var listed) ? listed : null;
            options.Add(SwapCatalogOption(asset, normalized, entry, unreachable));
        }
        return options;
    }

    public async Task<JsonObject> CreateCheckoutAsync(JsonObject input, CancellationToken cancellationToken = default)
    {
        // Payer-input validation only: once the wallet has minted, a parse failure is the
        // wallet violating the receive contract, not a 400.
        var (reference, expiry, requiredExpiry, fiatQuote, request) = await ValidatingInput(async () =>
        {
            var reference = RequiredString(input["reference"], "reference");
            var (amountMsats, quote) = await ResolveAmountAsync(RequiredKey(input, "amount"), cancellationToken).ConfigureAwait(false);
            // A caller-supplied expiry_seconds is a FLOOR (only the swap path sets it).
            var required = input["expiry_seconds"] is not null;
            var seconds = input["expiry_seconds"] is { } given ? Integers.Parse(given, "expiry_seconds") : InvoiceExpirySeconds;
            var metadata = input["metadata"] is JsonObject m ? Json.Clone(m) : new JsonObject();
            metadata["reference"] = reference;
            if (Encoding.UTF8.GetByteCount(Json.Encode(metadata)) > OpenReceiveTables.NwcMetadataMaxBytes)
            {
                throw new ValidationException("metadata is too large for NIP-47.");
            }
            string? description = null;
            if (input["memo"] is { } memo)
            {
                description = Json.String(memo) ?? throw new ValidationException("memo must be a string.");
                if (description.Length == 0) description = null;
            }
            var invoiceRequest = new MakeInvoiceRequest
            {
                AmountMsats = amountMsats,
                Description = description,
                DescriptionHash = input["description_hash"] is { } hash ? Json.String(hash) ?? throw new ValidationException("description_hash must be a string.") : null,
                Expiry = checked((int)seconds),
                MetadataJson = Json.Encode(metadata),
            };
            try
            {
                NwcNormalize.ValidateMakeInvoiceRequest(invoiceRequest);
            }
            catch (NwcValidationException e)
            {
                throw new ValidationException(e.Message);
            }
            return (reference, seconds, required, quote, invoiceRequest);
        }).ConfigureAwait(false);
        var raw = await CallNwc(() => NwcClient.MakeInvoiceAsync(NwcNormalize.ToMakeInvoiceParams(request), cancellationToken)).ConfigureAwait(false);
        MakeInvoiceResult wallet;
        try
        {
            wallet = NwcNormalize.MakeInvoice(raw);
        }
        catch (Exception e) when (e is NwcNormalizeException or InvalidOperationException or FormatException)
        {
            // Never blames the payer, and never puts the raw parse failure on the wire.
            throw new WalletContractException();
        }
        // The order is bound to this invoice's payment hash, so an invoice for any other
        // amount would settle the order at that amount. Lightning amounts here are whole
        // sats, so an honest wallet mints exactly this.
        if (wallet.AmountMsats != request.AmountMsats)
        {
            _logger?.LogError("checkout.invoice_amount.rejected: The wallet returned an invoice for {Got} msats when {Requested} were requested; the checkout was refused and no payer instructions were exposed.", wallet.AmountMsats, request.AmountMsats);
            throw new WalletContractException("Error with the backing NWC wallet: it returned an invoice for a different amount.");
        }
        var createdAt = wallet.CreatedAt ?? _clock();
        // The ledger row stores the wallet's OWN expires_at, so reuse buffering, reconciliation
        // and the expiry+grace close rule stay consistent with the real invoice.
        var requestedExpiresAt = createdAt + expiry;
        var expiresAt = wallet.ExpiresAt ?? requestedExpiresAt;
        var shortfall = requestedExpiresAt - expiresAt;
        if (Math.Abs(expiresAt - requestedExpiresAt) > InvoiceExpiryToleranceSeconds)
        {
            if (requiredExpiry && shortfall > InvoiceExpiryToleranceSeconds)
            {
                _logger?.LogError("checkout.invoice_expiry.rejected: The wallet did not honor the required invoice expiry (required {Required}s, got {Got}s). Use a wallet whose make_invoice honors expiry.", expiry, expiresAt - createdAt);
                throw new WalletContractException("Error with the backing NWC wallet: it did not honor the requested invoice expiry.");
            }
            _logger?.LogWarning("checkout.invoice_expiry.adjusted: The wallet clamped the requested invoice expiry (requested {Requested}s, got {Got}s); the wallet's own expiry is recorded on the attempt.", expiry, expiresAt - createdAt);
        }
        return new JsonObject
        {
            ["reference"] = reference,
            ["payment_hash"] = wallet.PaymentHash,
            ["bolt11"] = wallet.Invoice,
            ["amount_msats"] = wallet.AmountMsats,
            ["created_at"] = createdAt,
            ["created_at_source"] = wallet.CreatedAt is null ? "host" : "wallet",
            ["expires_at"] = expiresAt,
            ["fiat_quote"] = fiatQuote,
        };
    }

    /// <summary>One normalized page of wallet history (an unrecognized shape throws rather than reading as empty).</summary>
    public async Task<ListTransactionsResult> ReconciliationPageAsync(ListTransactionsRequest request, CancellationToken cancellationToken = default)
    {
        var raw = await CallNwc(() => NwcClient.ListTransactionsAsync(NwcNormalize.ToListTransactionsParams(request), cancellationToken)).ConfigureAwait(false);
        try
        {
            return NwcNormalize.ListTransactions(raw);
        }
        catch (NwcNormalizeException e)
        {
            throw new WalletFailureException(new NwcWalletError("UNSUPPORTED_METHOD", "NWC wallet returned an unrecognized list_transactions result.", false, null), e);
        }
    }

    /// <summary>
    /// The storage-agnostic one-off wallet walk over explicit attempts (the JS
    /// reconcilePayments twin). A hash a truncated walk could not decide is omitted.
    /// </summary>
    public async Task<IReadOnlyList<JsonObject>> ReconcilePaymentsAsync(IReadOnlyList<(string PaymentHash, long CreatedAt)> attempts, int overlapSeconds = 60, long? until = null, int? maxPages = null, CancellationToken cancellationToken = default)
    {
        if (attempts.Count == 0) return Array.Empty<JsonObject>();
        var checks = await WalletScan.ReconcileAsync(
            (request, ct) => ReconciliationPageAsync(request, ct),
            attempts.Select(a => new ReconcileAttempt(a.PaymentHash, a.CreatedAt)).ToArray(),
            _clock,
            maxPages ?? MaxPages,
            overlapSeconds,
            until,
            ct: cancellationToken).ConfigureAwait(false);
        return checks.Select(check => check.Transaction is null
            ? new JsonObject { ["payment_hash"] = check.PaymentHash, ["status"] = "not_found" }
            : PaymentResult(check.PaymentHash, check.Transaction)).ToList();
    }

    public async Task<JsonObject> QuoteSwapAsync(JsonObject input, CancellationToken cancellationToken = default)
    {
        var asset = ParsePayInAsset(input["pay_in_asset"]);
        var (amountMsats, _) = await ValidatingInput(() => ResolveAmountAsync(RequiredKey(input, "amount"), cancellationToken)).ConfigureAwait(false);
        var provider = await SelectProviderAsync(asset, cancellationToken).ConfigureAwait(false);
        var quote = await ThroughProvider(() => provider.QuoteAsync(new SwapQuoteInput(asset, amountMsats), cancellationToken)).ConfigureAwait(false);
        return Json.CompactObject(
            ("provider", quote.Provider ?? provider.Name),
            ("pay_asset", quote.PayAsset),
            ("available", quote.Available),
            ("pay_amount", quote.PayAmount),
            ("minimum_pay_amount", quote.MinimumPayAmount),
            ("maximum_pay_amount", quote.MaximumPayAmount),
            ("minimum_invoice_amount_msats", quote.MinimumInvoiceAmountMsats),
            ("maximum_invoice_amount_msats", quote.MaximumInvoiceAmountMsats),
            ("unavailable_reason", quote.UnavailableReason),
            ("unavailable_message", quote.UnavailableMessage));
    }

    /// <summary>
    /// Mint the shadow invoice and open the provider order. The result carries the public
    /// swap, its <c>checkout</c>, and the server-only <c>swap_data</c> the host must persist and
    /// never serialize toward a browser.
    /// </summary>
    public async Task<JsonObject> CreateSwapAsync(JsonObject input, CancellationToken cancellationToken = default)
    {
        var asset = ParsePayInAsset(input["pay_in_asset"]);
        if (!input.ContainsKey("amount")) throw new ValidationException("amount is required.");
        var provider = await SelectProviderAsync(asset, cancellationToken).ConfigureAwait(false);
        // Refuse before the invoice is made when the provider guard would refuse the create anyway.
        await ThroughProvider(() =>
        {
            provider.AssertCreateAvailable();
            return Task.FromResult(true);
        }).ConfigureAwait(false);
        // The shadow-invoice expiry is provider-mandated: no payer-supplied key can override it.
        var checkout = await CreateCheckoutAsync(new JsonObject
        {
            ["reference"] = Json.Clone(input["reference"]),
            ["amount"] = Json.Clone(input["amount"]),
            ["memo"] = Json.Clone(input["memo"]),
            ["metadata"] = Json.Clone(input["metadata"]),
            ["expiry_seconds"] = provider.InvoiceExpirySeconds,
        }, cancellationToken).ConfigureAwait(false);
        var order = await ThroughProvider(() => provider.CreateSwapAsync(
            new CreateSwapInput(asset, Json.String(checkout["bolt11"])!, Json.Long(checkout["amount_msats"])!.Value), cancellationToken)).ConfigureAwait(false);
        var swap = PublicSwap(order, Json.String(checkout["payment_hash"])!, Json.String(checkout["reference"])!);
        swap["checkout"] = checkout;
        swap["swap_data"] = new JsonObject { ["version"] = 1, ["provider_order"] = SwapJson.ToJson(order) };
        return swap;
    }

    public async Task<JsonObject> GetSwapAsync(string reference, string paymentHash, JsonObject swapData, CancellationToken cancellationToken = default)
    {
        var order = NormalizeSwapData(swapData);
        var provider = ProviderByName(Json.String(order["provider"])!);
        var current = await ThroughProvider(() => provider.GetStatusAsync(SwapJson.FromJson(order), cancellationToken)).ConfigureAwait(false);
        return PublicSwap(current, NormalizePaymentHash(paymentHash), RequiredString(JsonValue.Create(reference), "reference"));
    }

    public async Task<JsonObject> RefundSwapAsync(string reference, string paymentHash, JsonObject swapData, string refundAddress, CancellationToken cancellationToken = default)
    {
        var order = NormalizeSwapData(swapData);
        var hash = NormalizePaymentHash(paymentHash);
        var hostReference = RequiredString(JsonValue.Create(reference), "reference");
        var address = NormalizeRefundAddress(refundAddress, Json.String(order["pay_in_asset"]));
        var provider = ProviderByName(Json.String(order["provider"])!);
        var current = await ThroughProvider(() => provider.GetStatusAsync(SwapJson.FromJson(order), cancellationToken)).ConfigureAwait(false);
        if (current.State != "refund_required")
        {
            throw new ConflictException($"Swap cannot be refunded from provider state {current.State}.");
        }
        await ThroughProvider(async () =>
        {
            await provider.RequestRefundAsync(current, address, cancellationToken).ConfigureAwait(false);
            return true;
        }).ConfigureAwait(false);
        return await GetSwapAsync(hostReference, hash, swapData, cancellationToken).ConfigureAwait(false);
    }

    public async Task<JsonObject> ListRatesAsync(IReadOnlyList<string>? currencies = null, CancellationToken cancellationToken = default)
    {
        if (_priceProvider is null) throw new NotImplementedHttpException("No price provider is configured for rates.");
        var rates = new JsonObject();
        foreach (var raw in currencies ?? PriceCurrencies)
        {
            var currency = raw.Trim().ToUpperInvariant();
            if (!UpperCurrency().IsMatch(currency)) throw new ValidationException($"Invalid currencies entry: {currency}.");
            if (!PriceCurrencies.Contains(currency))
            {
                throw new ValidationException($"fiat.currency must be one of the configured priceCurrencies: {string.Join(", ", PriceCurrencies)}.");
            }
            rates[currency.ToLowerInvariant()] = await BtcFiatPriceOrUnavailableAsync(currency, cancellationToken).ConfigureAwait(false);
        }
        return new JsonObject { ["bitcoin"] = rates };
    }

    /// <summary>Forward an NWC-02 subscription to the wallet client.</summary>
    public Task SubscribeNotificationsAsync(Func<JsonObject, Task> handler, CancellationToken cancellationToken = default) =>
        NwcClient.SubscribeNotificationsAsync(handler, cancellationToken);

    /// <summary>One wallet row as a payment check: status, paid_at for a settlement, and the wallet details.</summary>
    public JsonObject PaymentResult(string hash, NwcTransaction transaction)
    {
        var status = Nwc.Settlement.Classify(transaction).Status;
        var observedAt = _clock();
        var details = new JsonObject { ["transaction"] = SwapJson.TransactionJson(transaction), ["observed_at"] = observedAt };
        var result = new JsonObject { ["payment_hash"] = hash, ["status"] = status };
        if (status == "settled")
        {
            result["paid_at"] = transaction.SettledAt is > 0 ? transaction.SettledAt : observedAt;
            details["paid_at_source"] = transaction.SettledAt is > 0 ? "settled_at" : "observed_at";
        }
        result["details"] = details;
        return result;
    }

    /// <summary>EVERY feed-side failure maps to the payer-facing retryable 503.</summary>
    private async Task<string> BtcFiatPriceOrUnavailableAsync(string currency, CancellationToken cancellationToken)
    {
        try
        {
            return await _priceProvider!.BtcFiatPriceAsync(currency, cancellationToken).ConfigureAwait(false);
        }
        catch (OpenReceiveHttpException)
        {
            throw;
        }
        catch (Exception)
        {
            // A currency the live feeds never quote is not an outage: retrying
            // cannot help. A custom provider that quotes it never gets here.
            if (!Rates.Rates.IsQuotedFiatCurrency(currency)) throw new ValidationException(Rates.Rates.UnquotedFiatCurrencyMessage(currency));
            throw new ServiceException(503, "INTERNAL", "Exchange rates are temporarily unavailable — please try again in a moment.", true);
        }
    }

    /// <summary>
    /// Fail-closed boot preflight: the connection must be receive-ready and speak an
    /// encryption mode we implement, and — unless overridden — must not advertise spend
    /// methods. A read failure fails the boot.
    /// </summary>
    private async Task WalletPreflightAsync(bool allowSpendCapable, CancellationToken cancellationToken)
    {
        JsonObject info;
        try
        {
            info = await NwcClient.PreflightAsync(cancellationToken).ConfigureAwait(false);
        }
        catch (NwcUriParseException)
        {
            throw;
        }
        catch (Exception e) when (e is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
        {
            throw new WalletPreflightException($"could not read wallet info ({e.GetType().Name}: {SecretSafeDiagnostics.Text(e.Message)}).", e);
        }
        var summary = NwcInfo.Summarize(
            Json.String(info["wallet_pubkey"]) ?? "",
            (info["relays"] as JsonArray)?.Select(Json.String).OfType<string>().ToArray() ?? Array.Empty<string>(),
            info);
        WalletSummary = summary;
        if (!summary.ReceiveCheckoutReady) throw new WalletPreflightException("the wallet does not advertise make_invoice and list_transactions.");
        if (summary.Encryption is null) throw new WalletPreflightException("the wallet supports no encryption mode OpenReceive speaks (NIP-04 or NIP-44 v2).");
        if (allowSpendCapable) return;
        if (summary.SpendMethods.Count > 0) throw new SpendCapableWalletException(summary.SpendMethods);
    }

    private bool SpendOverrideFromEnv(IReadOnlyDictionary<string, string?> env)
    {
        var raw = env.GetValueOrDefault(SpendOverrideEnv)?.Trim().ToLowerInvariant() ?? "";
        if (raw.Length == 0) return false;
        if (raw is "1" or "true" or "yes") return true;
        if (raw is not ("0" or "false" or "no"))
        {
            // Fail closed (no override), but never silently: a typo must not read as "unset".
            _logger?.LogWarning("[openreceive] Unrecognized {Env} value \"{Value}\"; treating it as disabled. Use 1/true/yes to enable.", SpendOverrideEnv, raw);
        }
        return false;
    }

    private static JsonObject NormalizeSwapData(JsonObject? data)
    {
        if (data is null || Json.Long(data["version"]) != 1 || data["provider_order"] is not JsonObject order
            || string.IsNullOrWhiteSpace(Json.String(order["provider"]))
            || string.IsNullOrWhiteSpace(Json.ScalarText(order["provider_order_id"])))
        {
            throw new ValidationException("swapData is invalid.");
        }
        return order;
    }

    private static string ParsePayInAsset(JsonNode? value)
    {
        var asset = Json.String(value);
        if (!SwapAssets.IsSwapPayInAsset(asset)) throw new ValidationException("payInAsset is not supported.");
        return asset!;
    }

    /// <summary>Lightning invoices are whole sats; round up so catalog limits match create.</summary>
    private static long NormalizeSwapAmountMsats(long amount)
    {
        if (amount < 1000) throw new ValidationException("amountMsats must be an integer >= 1000.");
        return (amount + 999) / 1000 * 1000;
    }

    private IPriceProvider DefaultPriceProvider(IReadOnlyDictionary<string, string?> env, HttpClient http)
    {
        var (primary, fallback) = Rates.Rates.ReadPriceFeedUrlOverrides(env);
        return Rates.Rates.CreateCachedLivePriceFeed(PriceCurrencies, http, _clock, null, primary, fallback);
    }

    /// <summary>FixedFloat-compatible providers from LSC_URI_PRIMARY and LSC_URI_BACKUP, in that order, without duplicates.</summary>
    public static IReadOnlyList<ISwapProvider> ProvidersFromEnvironment(IReadOnlyDictionary<string, string?> env, HttpClient http, Func<long>? clock = null, ILogger? logger = null)
    {
        var providers = new List<ISwapProvider>();
        foreach (var name in new[] { "LSC_URI_PRIMARY", "LSC_URI_BACKUP" })
        {
            var value = env.GetValueOrDefault(name)?.Trim();
            if (string.IsNullOrEmpty(value)) continue;
            LscConnection connection;
            try
            {
                connection = LscUri.Parse(value);
            }
            catch (Exception e)
            {
                throw new ConfigurationException($"{name} is set, but it is not a valid Lightning Swap Connect URI: {SecretSafeDiagnostics.Text(LscUri.Redact(e.Message))}");
            }
            var provider = FixedFloatCompatibleProvider.FromLsc(connection, http, clock);
            if (providers.All(p => p.Name != provider.Name)) providers.Add(provider);
        }
        return providers;
    }

    /// <summary>One transient cache and one request guard per provider, sized by the provider's own limits.</summary>
    private void AttachSwapProviderRuntime()
    {
        foreach (var provider in SwapProviders)
        {
            provider.AttachSwapCache(new TransientSwapCache(_clock, (message, error) =>
                _logger?.LogWarning("swap.cache.stale provider={Provider} message={Message} error={Error}", provider.Name, message, error)));
            provider.AttachWeightBudget(new SwapProviderWeightBudget(provider.Name, _clock, provider.Limits));
            provider.AttachApiRequestLogger(entry => _logger?.LogDebug("swap.provider.request provider={Provider} path={Path}", entry.Provider, entry.Path));
            provider.AttachApiResponseLogger(entry => _logger?.LogDebug("swap.provider.response provider={Provider} path={Path} status={Status} ok={Ok} code={Code}", entry.Provider, entry.Path, entry.Status, entry.Ok, entry.Code));
        }
    }

    private async Task<Dictionary<string, (SwapProviderAsset Asset, string Provider)>> ResolveSwapProviderCatalogAsync(CancellationToken cancellationToken)
    {
        foreach (var provider in SwapProviders)
        {
            IReadOnlyList<SwapProviderAsset> catalog;
            try
            {
                catalog = await provider.PayInAssetCatalogAsync(cancellationToken).ConfigureAwait(false);
            }
            catch (Exception e) when (e is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
            {
                continue;
            }
            var byAsset = new Dictionary<string, (SwapProviderAsset, string)>(StringComparer.Ordinal);
            foreach (var item in catalog) byAsset[item.PayAsset] = (item, provider.Name);
            return byAsset;
        }
        return new Dictionary<string, (SwapProviderAsset, string)>();
    }

    private static JsonObject SwapCatalogOption(OpenReceiveSwapAssetInfo asset, long amountMsats, (SwapProviderAsset Asset, string Provider)? entry, bool catalogUnreachable)
    {
        if (entry is not { } found)
        {
            var (reason, message) = catalogUnreachable
                ? ("provider_unreachable", "The swap provider is temporarily unreachable.")
                : ("provider_unconfigured", "Automated swaps are not configured for this asset.");
            return new JsonObject
            {
                ["pay_in_asset"] = asset.PayInAsset,
                ["label"] = asset.Label,
                ["network_label"] = asset.NetworkLabel,
                ["provider"] = "",
                ["available"] = false,
                ["unavailable_reason"] = reason,
                ["unavailable_message"] = message,
            };
        }
        var providerAsset = found.Asset;
        var minimum = providerAsset.MinimumInvoiceAmountMsats;
        var maximum = providerAsset.MaximumInvoiceAmountMsats;
        string? limitReason = null;
        if (amountMsats > 0 && minimum is { } min && amountMsats < min) limitReason = "amount_too_small";
        else if (amountMsats > 0 && maximum is { } max && amountMsats > max) limitReason = "amount_too_large";
        var unavailable = providerAsset.Available == false;
        var finalReason = limitReason ?? (unavailable ? providerAsset.UnavailableReason : null);
        var finalMessage = limitReason switch
        {
            "amount_too_small" => "This invoice is below the provider minimum.",
            "amount_too_large" => "This invoice is above the provider maximum.",
            _ => unavailable ? providerAsset.UnavailableMessage : null,
        };
        var option = new JsonObject
        {
            ["pay_in_asset"] = asset.PayInAsset,
            ["label"] = asset.Label,
            ["network_label"] = asset.NetworkLabel,
            ["provider"] = found.Provider,
            ["available"] = finalReason is null && !unavailable,
        };
        foreach (var (key, value) in Json.CompactObject(
            ("unavailable_reason", finalReason),
            ("unavailable_message", finalMessage),
            ("minimum_pay_amount", providerAsset.MinimumPayAmount),
            ("maximum_pay_amount", providerAsset.MaximumPayAmount),
            ("minimum_invoice_amount_msats", minimum),
            ("maximum_invoice_amount_msats", maximum)).ToList())
        {
            option[key] = value?.DeepClone();
        }
        return option;
    }

    private async Task<(long AmountMsats, JsonObject? FiatQuote)> ResolveAmountAsync(JsonNode? input, CancellationToken cancellationToken)
    {
        var amount = input as JsonObject ?? new JsonObject();
        if (amount.ContainsKey("sats")) return (Money.DirectToMsats("SATS", amount["sats"]), null);
        var currency = RequiredString(amount["currency"], "amount.currency").ToUpperInvariant();
        var value = RequiredString(amount["value"], "amount.value");
        if (currency is "BTC" or "SAT" or "SATS") return (Money.DirectToMsats(currency, value), null);
        if (_priceProvider is null) throw new ValidationException("price provider is not configured");
        if (!PriceCurrencies.Contains(currency))
        {
            throw new ValidationException($"fiat.currency must be one of the configured priceCurrencies: {string.Join(", ", PriceCurrencies)}.");
        }
        var price = await BtcFiatPriceOrUnavailableAsync(currency, cancellationToken).ConfigureAwait(false);
        var msats = Money.QuoteFiatToMsats(value, price);
        return (msats, new JsonObject
        {
            ["fiat"] = new JsonObject { ["currency"] = currency, ["value"] = value },
            ["btc_fiat_price"] = price,
            ["amount_msats"] = msats,
            ["as_of"] = _clock(),
        });
    }

    /// <summary>A false accept sends the payer's money somewhere unrecoverable, so the address is checksum-checked against the order's own network.</summary>
    private static string NormalizeRefundAddress(string? value, string? payInAsset)
    {
        if (!SwapAssets.IsSwapPayInAsset(payInAsset)) throw new InternalHostException("Swap recovery requires a supported pay-in asset/network.");
        var normalized = value?.Trim() ?? "";
        if (normalized.Length == 0 || normalized.Length > 300) throw new ValidationException("refundAddress is invalid.");
        if (!SwapAddress.IsValidSwapAddressForPayInAsset(payInAsset!, normalized)) throw new ValidationException($"refundAddress is not a valid {payInAsset} address.");
        return normalized;
    }

    /// <summary>
    /// Run one outbound provider call, mapping its transport failures to the 502/503 the swap
    /// routes declare. The provider's own text is logged for the operator, never sent.
    /// </summary>
    private async Task<T> ThroughProvider<T>(Func<Task<T>> operation)
    {
        try
        {
            return await operation().ConfigureAwait(false);
        }
        catch (OpenReceiveHttpException)
        {
            throw;
        }
        catch (Exception error) when (SwapTransportFailures.Classify(error) is { } failure)
        {
            if (failure == SwapTransportFailure.RateLimited) LogProviderRateLimit(error);
            else _logger?.LogWarning("swap.provider.{Failure}: {Error}", failure == SwapTransportFailure.Refused ? "refused" : "unreachable", SecretSafeDiagnostics.Text($"{error.GetType().Name}: {error.Message}"));
            if (failure == SwapTransportFailure.Refused) throw new ServiceException(502, "INTERNAL", SwapProviderRefusedMessage);
            throw new ServiceException(503, "INTERNAL", failure == SwapTransportFailure.RateLimited ? SwapProviderRateLimitedMessage : SwapProviderUnreachableMessage, true);
        }
    }

    private void LogProviderRateLimit(Exception error)
    {
        var denial = (error as SwapWeightBudgetException)?.Denial;
        var cause = $"{denial?.Provider}:{denial?.Path}:{denial?.Reason ?? "provider"}";
        var now = _clock();
        if (_rateLimitLogTimes.TryGetValue(cause, out var last) && now - last < SwapProviderRateLimitLogIntervalSeconds) return;
        _rateLimitLogTimes[cause] = now;
        if (denial is null)
        {
            _logger?.LogWarning("swap.provider.rate_limited: The swap provider answered 429 (rate limited); new calls stand off until its wait is over.");
            return;
        }
        _logger?.LogWarning("swap.provider.rate_limited: {Message} provider={Provider} path={Path} reason={Reason}",
            denial.Reason == "backoff"
                ? "Swap provider call refused locally: standing off after the provider's 429."
                : "Swap provider call refused locally: this process reached the per-minute limit it keeps for FixedFloat.",
            denial.Provider, denial.Path, denial.Reason);
    }

    /// <summary>
    /// The provider a quote or an order goes to. First the provider whose whole catalog answers
    /// now (currencies and rates): the one the payment-method list shows the payer, so the quote
    /// and the order come from the provider whose options they chose from. The currency list
    /// alone cannot say a provider is there: it is cached for a day and served for two more
    /// after a failed refresh. When no provider answers in full: primary-only while healthy;
    /// backup only when primary is down, never to fill gaps for assets the primary omits.
    /// </summary>
    private async Task<ISwapProvider> SelectProviderAsync(string asset, CancellationToken cancellationToken)
    {
        for (var index = 0; index < SwapProviders.Count; index++)
        {
            var provider = SwapProviders[index];
            IReadOnlyList<SwapProviderAsset> catalog;
            try
            {
                catalog = await provider.PayInAssetCatalogAsync(cancellationToken).ConfigureAwait(false);
            }
            catch (Exception e) when (e is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
            {
                continue;
            }
            if (catalog.Any(item => item.PayAsset == asset))
            {
                if (index > 0)
                {
                    _logger?.LogWarning("swap.provider.failover: Primary swap provider unavailable; using backup. provider={Provider} pay_in_asset={Asset} failed_providers={Failed}",
                        provider.Name, asset, string.Join(",", SwapProviders.Take(index).Select(failed => failed.Name)));
                }
                return provider;
            }
            // A provider that answers and omits the asset settles nothing here; the rule below decides.
            break;
        }
        foreach (var provider in SwapProviders)
        {
            IReadOnlySet<string> supported;
            try
            {
                supported = await provider.SupportedPayInAssetsAsync(cancellationToken).ConfigureAwait(false);
            }
            catch (Exception e) when (e is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
            {
                continue;
            }
            if (supported.Contains(asset)) return provider;
            throw UnsupportedSwapAsset(asset);
        }
        throw UnsupportedSwapAsset(asset);
    }

    private static ServiceException UnsupportedSwapAsset(string asset) => new(503, "INTERNAL", $"No configured swap provider supports {asset}.");

    private ISwapProvider ProviderByName(string name) =>
        SwapProviders.FirstOrDefault(p => p.Name == name) ?? throw new ServiceException(503, "INTERNAL", $"Swap provider {name} is not configured.");

    private static JsonObject PublicSwap(SwapOrder order, string hash, string reference) => Json.CompactObject(
        ("payment_hash", hash),
        ("reference", reference),
        ("provider", order.Provider),
        ("pay_in_asset", order.PayInAsset),
        ("deposit_address", order.DepositAddress),
        ("deposit_memo", order.DepositMemo),
        ("deposit_amount", order.DepositAmount),
        ("provider_state", order.State),
        ("provider_expires_at", order.ExpiresAt),
        ("deposit_tx_id", order.DepositTxId),
        ("payout_tx_id", order.PayoutTxId),
        ("refund_tx_id", order.RefundTxId),
        ("refund_reason", order.RefundReason),
        ("refund_amount", order.RefundAmount),
        ("attention", order.Attention),
        // Explains the attempt to the payer; provider_token stays server-only.
        ("attention_reason", order.AttentionReason),
        ("deposit_received_amount", order.DepositReceivedAmount),
        ("emergency_repeat", order.EmergencyRepeat),
        ("provider_order_id", string.IsNullOrEmpty(order.ProviderOrderId) ? null : order.ProviderOrderId),
        ("fee", order.Fee is null ? null : SwapJson.FeeJson(order.Fee)));

    /// <summary>
    /// Wallet failures normalize to the shared error vocabulary; the engine's own errors pass
    /// through. Never retried: a retry after an exception inside make_invoice would mint two
    /// invoices for one attempt.
    /// </summary>
    private static async Task<T> CallNwc<T>(Func<Task<T>> call)
    {
        try
        {
            return await call().ConfigureAwait(false);
        }
        catch (OpenReceiveHttpException)
        {
            throw;
        }
        catch (Exception e)
        {
            throw new WalletFailureException(NwcErrors.Normalize(e), e);
        }
    }

    /// <summary>The payer-input parse boundary: a missing or malformed field inside the block is a 400, not a 500.</summary>
    private static async Task<T> ValidatingInput<T>(Func<Task<T>> work)
    {
        try
        {
            return await work().ConfigureAwait(false);
        }
        catch (OpenReceiveHttpException)
        {
            throw;
        }
        catch (ArgumentException e)
        {
            throw new ValidationException(e.Message);
        }
        catch (OverflowException e)
        {
            throw new ValidationException(e.Message);
        }
    }

    private static JsonNode? RequiredKey(JsonObject record, string key) =>
        record.ContainsKey(key) ? record[key] : throw new ValidationException($"{key} is required.");

    private static string RequiredString(JsonNode? value, string field)
    {
        var text = Json.ScalarText(value)?.Trim() ?? "";
        if (text.Length == 0) throw new ValidationException($"{field} is required.");
        return text;
    }

    private static string NormalizePaymentHash(string? value)
    {
        var hash = (value ?? "").Trim().ToLowerInvariant();
        if (hash.Length == 0) throw new ValidationException("payment_hash is required.");
        if (!LowerHex64().IsMatch(hash)) throw new ValidationException("payment_hash must be 64 hexadecimal characters");
        return hash;
    }
}
