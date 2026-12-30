using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Logging;
using OpenReceive.Generated;
using OpenReceive.Nwc;
using OpenReceive.Support;

namespace OpenReceive.Server;

/// <summary>What the resolver hook receives for one route.</summary>
public sealed record ResolveCheckoutArgs(string Action, object? Request, string Reference, JsonObject Input, string? PayInAsset = null);

/// <summary>What the commit hook receives before a create response; a throw withholds the payer instructions.</summary>
public sealed record CheckoutCreatedEvent(string Reference, string PaymentHash, JsonObject Checkout, JsonObject? SwapData, string? ClientIp);

/// <summary>
/// The advanced hook surface behind the routes (custom-repository hosts and the shared HTTP
/// vectors). <see cref="Engine"/> derives all of them from a host and the library repository.
/// </summary>
public sealed class RequestHandlerHooks
{
    public required Func<AuthorizeContext, CancellationToken, Task<bool>> Authorize { get; init; }

    /// <summary>
    /// The host order for a route: <c>amount</c>, optional <c>description</c>, and for an
    /// existing attempt <c>payment_hash</c>, <c>checkout</c> and <c>swap_data</c>. Optional:
    /// <c>paid</c> + <c>paid_attempt</c> for a paid reference, <c>pending_payment_hash</c> on prepare.
    /// </summary>
    public required Func<ResolveCheckoutArgs, CancellationToken, Task<JsonObject>> ResolveCheckout { get; init; }

    public required Func<CheckoutCreatedEvent, CancellationToken, Task> OnCheckoutCreated { get; init; }

    /// <summary>A settlement seen by a storage-agnostic payments/check.</summary>
    public required Func<SettlementEvent, CancellationToken, Task> OnPaid { get; init; }

    /// <summary>Optional limiter: false (or a thrown <see cref="RateLimitedException"/>) refuses with 429.</summary>
    public Func<AuthorizeContext, CancellationToken, Task<bool>>? RateLimit { get; init; }

    /// <summary>The framework request → client address stamped on committed rows.</summary>
    public Func<object?, string?>? ClientIp { get; init; }
}

/// <summary>A request as the framework-free handler reads it.</summary>
public sealed class OpenReceiveHttpRequest
{
    public required string Method { get; init; }
    /// <summary>The full request path (the prefix is stripped by <see cref="OpenReceiveRouter"/>).</summary>
    public required string Path { get; init; }
    /// <summary>The raw query string without the leading '?'.</summary>
    public string QueryString { get; init; } = "";
    public required Func<string, string?> Header { get; init; }
    public Stream Body { get; init; } = Stream.Null;
    public long? ContentLength { get; init; }
    /// <summary>The framework's own request (HttpContext under ASP.NET Core): what authorize, a custom limiter and the client-IP extractor receive.</summary>
    public object? HostRequest { get; init; }
}

/// <summary>A status, headers and a JSON body.</summary>
public sealed record OpenReceiveHttpResponse(int Status, IReadOnlyDictionary<string, string> Headers, JsonObject Body);

/// <summary>
/// The framework-free route implementations (the PHP RequestHandler / Ruby request_handler.rb
/// twin): raw body, a request and a request id in; a status, headers and JSON body out.
/// Routing, authorize and error semantics live here once for every mount.
/// </summary>
public sealed partial class RequestHandler
{
    public const int MaxReferenceLength = 200;
    public const int MaxMemoLength = 500;
    public const int MaxBodyBytes = 64 * 1024;

    /// <summary>Declared fields per route (additionalProperties: false, snake_case only).</summary>
    public static readonly IReadOnlyDictionary<string, string[]> RouteBodyFields = new Dictionary<string, string[]>
    {
        ["checkout.prepare"] = new[] { "reference" },
        ["checkout.create"] = new[] { "reference", "memo", "metadata" },
        ["payment.check"] = new[] { "reference", "payment_hash" },
        ["swap.quote"] = new[] { "reference", "pay_in_asset" },
        ["swap.create"] = new[] { "reference", "pay_in_asset", "memo", "metadata" },
        ["swap.read"] = new[] { "reference", "payment_hash" },
        ["swap.refund"] = new[] { "reference", "payment_hash", "refund_address" },
    };

    /// <summary>Payer-facing subset of a settlement's wallet details; never widen to preimage or invoice.</summary>
    public static readonly IReadOnlyList<string> PublicTransactionFields = new[] { "payment_hash", "transaction_state", "amount_msats", "fees_paid_msats", "created_at", "settled_at", "expires_at" };

    [GeneratedRegex("^[0-9a-f]{64}$")]
    private static partial Regex LowerHex64();

    [GeneratedRegex("^[A-Za-z]{3}$")]
    private static partial Regex ThreeLetters();

    private readonly RequestHandlerHooks _hooks;
    private readonly ILogger? _logger;

    public Service Service { get; }

    public RequestHandler(Service service, RequestHandlerHooks hooks, ILogger? logger = null)
    {
        Service = service;
        _hooks = hooks;
        _logger = logger;
    }

    public Task<OpenReceiveHttpResponse> PrepareCheckoutAsync(string rawBody, OpenReceiveHttpRequest request, string requestId, CancellationToken ct = default) => Handle(requestId, async () =>
    {
        var body = Parse(rawBody, "checkout.prepare", request);
        var reference = RequiredReference(body);
        await Guard("checkout.prepare", request, reference, null, ct).ConfigureAwait(false);
        var resolved = await ResolveHost("checkout.prepare", request, reference, body, null, ct).ConfigureAwait(false);
        if (Json.IsTrue(resolved["paid"])) return Success(200, PaidPrepare(reference, resolved), requestId);
        var prepared = await Service.PrepareCheckoutAsync(new JsonObject { ["amount"] = RequiredAmount(resolved) }, ct).ConfigureAwait(false);
        var output = new JsonObject();
        foreach (var (key, value) in prepared.ToList())
        {
            prepared.Remove(key);
            output[key] = value;
        }
        output["reference"] = reference;
        if (ResolvedDescription(resolved) is { } description) output["description"] = description;
        // The newest unpaid attempt, when the resolver names one: a page rebuilt from the
        // reference alone polls this hash, so a payment made just before a reload still reaches the screen.
        if (Json.String(resolved["pending_payment_hash"]) is { Length: > 0 } pending) output["pending_payment_hash"] = pending.ToLowerInvariant();
        return Success(200, output, requestId);
    });

    private static JsonObject PaidPrepare(string reference, JsonObject resolved)
    {
        var checkout = resolved["checkout"] as JsonObject ?? new JsonObject();
        return new JsonObject
        {
            ["reference"] = reference,
            ["amount_msats"] = Json.Clone(checkout["amount_msats"]),
            ["fiat_quote"] = Json.Clone(checkout["fiat_quote"]),
            ["payment_methods"] = new JsonArray(),
            ["paid"] = PaidAttemptBody(resolved),
        };
    }

    /// <summary>The <c>paid</c> object (OpenAPI PaidAttempt) for the attempt that paid a reference.</summary>
    private static JsonObject PaidAttemptBody(JsonObject attempt)
    {
        var swap = Json.IsTrue(attempt["swap"]);
        var paid = new JsonObject
        {
            ["payment_hash"] = (Json.String(attempt["payment_hash"]) ?? "").ToLowerInvariant(),
            ["rail"] = swap ? "swap" : "lightning",
        };
        if (!swap) paid["bolt11"] = Json.Clone(attempt["checkout"]?["bolt11"]);
        if (attempt["paid_at"] is { } paidAt) paid["paid_at"] = paidAt.DeepClone();
        return paid;
    }

    /// <summary>
    /// Storage-aware callers pass <paramref name="reconcilePass"/> (this request's gated pass) and
    /// <paramref name="earlierAttemptsUnpaid"/>, which checks the order's unpaid attempts against
    /// the wallet before a mint and throws when one was paid.
    /// </summary>
    public Task<OpenReceiveHttpResponse> CreateCheckoutAsync(string rawBody, OpenReceiveHttpRequest request, string requestId, ReconcilePass? reconcilePass = null,
        Func<string, ReconcilePass?, CancellationToken, Task>? earlierAttemptsUnpaid = null, CancellationToken ct = default) => Handle(requestId, async () =>
    {
        var body = Parse(rawBody, "checkout.create", request);
        var reference = RequiredReference(body);
        await AuthorizeAction("checkout.create", request, reference, null, ct).ConfigureAwait(false);
        var resolved = await ResolveHost("checkout.create", request, reference, body, null, ct).ConfigureAwait(false);
        var reused = resolved["payment_hash"] is not null;
        JsonObject checkout;
        if (reused)
        {
            checkout = CommittedCheckout(reference, resolved);
        }
        else
        {
            // Rate limits meter minting only: re-serving a committed attempt costs no wallet call.
            await EnforceRateLimit("checkout.create", request, reference, null, ct).ConfigureAwait(false);
            if (earlierAttemptsUnpaid is not null) await earlierAttemptsUnpaid(reference, reconcilePass, ct).ConfigureAwait(false);
            checkout = await Service.CreateCheckoutAsync(new JsonObject
            {
                ["reference"] = reference,
                ["amount"] = RequiredAmount(resolved),
                ["memo"] = MintMemo(body, resolved),
                ["metadata"] = Json.Clone(body["metadata"]),
            }, ct).ConfigureAwait(false);
            await Commit(checkout, null, request, ct).ConfigureAwait(false);
        }
        checkout.Remove("created_at_source");
        var output = new JsonObject
        {
            ["checkout"] = checkout,
            // The catalog rides along with the mint, amount-aware against this attempt's invoice amount.
            ["payment_methods"] = await Service.ListSwapOptionsAsync(Json.Long(checkout["amount_msats"]) ?? 0, ct).ConfigureAwait(false),
        };
        if (ResolvedDescription(resolved) is { } description) output["description"] = description;
        return Success(201, output, requestId);
    });

    /// <summary>
    /// Storage-aware callers pass <paramref name="reconcilePass"/> plus <paramref name="attemptStatus"/>;
    /// the requested hash is then served from the pass or the host row — never a second
    /// per-invoice wallet walk. Storage-agnostic callers omit both and run a one-attempt walk.
    /// </summary>
    public Task<OpenReceiveHttpResponse> CheckPaymentAsync(string rawBody, OpenReceiveHttpRequest request, string requestId, ReconcilePass? reconcilePass = null,
        Func<string, CancellationToken, Task<(string Status, long? PaidAt)?>>? attemptStatus = null, CancellationToken ct = default) => Handle(requestId, async () =>
    {
        var body = Parse(rawBody, "payment.check", request);
        var reference = RequiredReference(body);
        // Payer input is shape-validated BEFORE any host hook runs.
        var requestedHash = RequiredPaymentHash(body["payment_hash"]);
        await Guard("payment.check", request, reference, requestedHash, ct).ConfigureAwait(false);
        var resolved = await ResolveHost("payment.check", request, reference, body, null, ct).ConfigureAwait(false);
        var hash = SelectedPaymentHash(resolved, requestedHash);
        var checkout = CommittedCheckout(reference, resolved);
        var checkedResult = reconcilePass is null
            ? await CheckedViaWallet(hash, checkout, ct).ConfigureAwait(false)
            : await CheckedFromPass(hash, reconcilePass, attemptStatus, ct).ConfigureAwait(false);
        // Every attempt of a paid order answers the attempt that paid it.
        if (resolved["paid_attempt"] is JsonObject paidAttempt) checkedResult["paid"] = PaidAttemptBody(paidAttempt);
        checkedResult["payment_methods"] = await Service.ListSwapOptionsAsync(Json.Long(checkout["amount_msats"]) ?? 0, ct).ConfigureAwait(false);
        return Success(200, checkedResult, requestId);
    });

    public Task<OpenReceiveHttpResponse> QuoteSwapAsync(string rawBody, OpenReceiveHttpRequest request, string requestId, CancellationToken ct = default) => Handle(requestId, async () =>
    {
        var body = Parse(rawBody, "swap.quote", request);
        var reference = RequiredReference(body);
        var asset = Required(body["pay_in_asset"], "pay_in_asset");
        await Guard("swap.quote", request, reference, null, ct).ConfigureAwait(false);
        var resolved = await ResolveHost("swap.quote", request, reference, body, asset, ct).ConfigureAwait(false);
        return Success(200, await Service.QuoteSwapAsync(new JsonObject { ["amount"] = RequiredAmount(resolved), ["pay_in_asset"] = asset }, ct).ConfigureAwait(false), requestId);
    });

    public Task<OpenReceiveHttpResponse> CreateSwapAsync(string rawBody, OpenReceiveHttpRequest request, string requestId, ReconcilePass? reconcilePass = null,
        Func<string, ReconcilePass?, CancellationToken, Task>? earlierAttemptsUnpaid = null, CancellationToken ct = default) => Handle(requestId, async () =>
    {
        var body = Parse(rawBody, "swap.create", request);
        var reference = RequiredReference(body);
        var asset = Required(body["pay_in_asset"], "pay_in_asset");
        await AuthorizeAction("swap.create", request, reference, null, ct).ConfigureAwait(false);
        var resolved = await ResolveHost("swap.create", request, reference, body, asset, ct).ConfigureAwait(false);
        var reused = resolved["payment_hash"] is not null;
        JsonObject swap;
        if (reused)
        {
            var data = RequiredSwapData(resolved["swap_data"]);
            swap = await Service.GetSwapAsync(reference, Json.String(resolved["payment_hash"]) ?? "", data, ct).ConfigureAwait(false);
            swap["checkout"] = CommittedCheckout(reference, resolved);
        }
        else
        {
            await EnforceRateLimit("swap.create", request, reference, null, ct).ConfigureAwait(false);
            if (earlierAttemptsUnpaid is not null) await earlierAttemptsUnpaid(reference, reconcilePass, ct).ConfigureAwait(false);
            // Explicit, validated fields only: the raw payer body never reaches the service.
            swap = await Service.CreateSwapAsync(new JsonObject
            {
                ["reference"] = reference,
                ["amount"] = RequiredAmount(resolved),
                ["pay_in_asset"] = asset,
                ["memo"] = MintMemo(body, resolved),
                ["metadata"] = Json.Clone(body["metadata"]),
            }, ct).ConfigureAwait(false);
            await Commit((JsonObject)swap["checkout"]!, swap["swap_data"] as JsonObject, request, ct).ConfigureAwait(false);
        }
        swap.Remove("swap_data");
        (swap["checkout"] as JsonObject)?.Remove("created_at_source");
        return Success(201, new JsonObject { ["swap"] = swap }, requestId);
    });

    public Task<OpenReceiveHttpResponse> GetSwapAsync(string rawBody, OpenReceiveHttpRequest request, string requestId, CancellationToken ct = default) =>
        SwapAction("swap.read", rawBody, request, requestId, (reference, hash, data, _) => Service.GetSwapAsync(reference, hash, data, ct), ct);

    public Task<OpenReceiveHttpResponse> RefundSwapAsync(string rawBody, OpenReceiveHttpRequest request, string requestId, CancellationToken ct = default) =>
        SwapAction("swap.refund", rawBody, request, requestId, (reference, hash, data, body) =>
            Service.RefundSwapAsync(reference, hash, data, Required(body["refund_address"], "refund_address"), ct), ct);

    public Task<OpenReceiveHttpResponse> ReadRatesAsync(string queryString, OpenReceiveHttpRequest request, string requestId, CancellationToken ct = default) => Handle(requestId, async () =>
    {
        string? raw = null;
        foreach (var pair in queryString.TrimStart('?').Split('&'))
        {
            if (pair.Length == 0) continue;
            var parts = pair.Split('=', 2);
            if (Uri.UnescapeDataString(parts[0].Replace('+', ' ')) == "currencies" && raw is null)
            {
                raw = Uri.UnescapeDataString((parts.Length > 1 ? parts[1] : "").Replace('+', ' '));
            }
        }
        var currencies = ParseRatesCurrencies(raw);
        return Success(200, await Service.ListRatesAsync(currencies, ct).ConfigureAwait(false), requestId);
    });

    /// <summary>The payer's ?currencies filter, shape-checked at the wire boundary.</summary>
    public static IReadOnlyList<string>? ParseRatesCurrencies(string? raw)
    {
        if (raw is null) return null;
        var currencies = raw.Split(',').Select(v => v.Trim()).Where(v => v.Length > 0).ToList();
        if (currencies.Count == 0 || currencies.Any(v => !ThreeLetters().IsMatch(v)))
        {
            throw new ValidationException("currencies must be a comma-separated list of three-letter currency codes.");
        }
        return currencies;
    }

    /// <summary>
    /// Only an error carrying a code from the canonical contract enum keeps its status, code and
    /// message on the wire; anything else — a leaked library exception included — is redacted
    /// to an opaque 500 (and reported by class name only).
    /// </summary>
    public OpenReceiveHttpResponse ErrorResponse(Exception error, string requestId)
    {
        if (error is not OpenReceiveHttpException http || !OpenReceiveTables.ErrorCodes.Contains(http.Code))
        {
            ReportUnexpectedError(error, requestId);
            return new OpenReceiveHttpResponse(500, Headers(requestId), new JsonObject
            {
                ["code"] = "INTERNAL",
                ["message"] = "Internal server error.",
                ["request_id"] = requestId,
            });
        }
        var body = new JsonObject
        {
            ["code"] = http.Code,
            ["message"] = error is WalletFailureException ? WalletFailureMessage(http, requestId) : SecretSafeDiagnostics.Text(http.Message),
        };
        if (http.Retryable is { } retryable) body["retryable"] = retryable;
        body["request_id"] = requestId;
        var headers = Headers(requestId);
        if (http.RetryAfterSeconds is { } retryAfter) headers["retry-after"] = Math.Max(1, retryAfter).ToString(CultureInfo.InvariantCulture);
        return new OpenReceiveHttpResponse(http.Status, headers, body);
    }

    /// <summary>
    /// What a payer is told about a failed wallet call: the fixed sentence for its code. The
    /// error's own message is the wallet's or the relay's words ("timed out … on wss://…", a
    /// node's internal error line): they go to the server's log, redacted, never to the payer.
    /// </summary>
    private string WalletFailureMessage(OpenReceiveHttpException failure, string requestId)
    {
        try
        {
            _logger?.LogWarning("[openreceive] wallet.call.failed code={Code} request_id={RequestId}: {Error}", failure.Code, requestId, SecretSafeDiagnostics.Text(failure.Message));
        }
        catch (Exception)
        {
            // Diagnostics never affect the response.
        }
        return NwcErrors.MessageFor(failure.Code);
    }

    private async Task<JsonObject> CheckedViaWallet(string hash, JsonObject checkout, CancellationToken ct)
    {
        var createdAt = Json.Long(checkout["created_at"]) ?? throw new InternalHostException("The host payment attempt has no created_at.");
        var results = await Service.ReconcilePaymentsAsync(new[] { (hash, createdAt) }, cancellationToken: ct).ConfigureAwait(false);
        var checkedResult = results.FirstOrDefault()
            ?? throw new WalletFailureException(new NwcWalletError("WALLET_UNAVAILABLE", "payment reconciliation did not complete: the wallet history walk ended before this invoice could be confirmed", true, null));
        if (Json.String(checkedResult["status"]) == "settled" && Json.Long(checkedResult["paid_at"]) is { } paidAt)
        {
            await _hooks.OnPaid(new SettlementEvent(hash, paidAt, checkedResult["details"] is JsonObject d ? Json.Clone(d) : null), ct).ConfigureAwait(false);
        }
        return PublicChecked(checkedResult);
    }

    private static async Task<JsonObject> CheckedFromPass(string hash, ReconcilePass pass, Func<string, CancellationToken, Task<(string Status, long? PaidAt)?>>? attemptStatus, CancellationToken ct)
    {
        if (pass.Reason == "ran")
        {
            foreach (var check in pass.Checks)
            {
                // A not_found pass result falls through to the row: a wallet that ignores
                // unpaid: true must not flap a pending attempt.
                if ((Json.String(check["payment_hash"]) ?? "").ToLowerInvariant() == hash && Json.String(check["status"]) != "not_found")
                {
                    return PublicChecked(check);
                }
            }
        }
        var row = attemptStatus is null ? null : await attemptStatus(hash, ct).ConfigureAwait(false);
        if (row is not { } found) throw new NotFoundException("Payment attempt not found for this reference.");
        // Row attention serves as pending on the wire (operator state, not payer information).
        var result = new JsonObject { ["payment_hash"] = hash, ["status"] = found.Status == "attention" ? "pending" : found.Status };
        if (found.PaidAt is { } paidAt) result["paid_at"] = paidAt;
        return result;
    }

    private static JsonObject PublicChecked(JsonObject checkedResult)
    {
        var copy = new JsonObject();
        foreach (var (key, value) in checkedResult)
        {
            if (key is "details" or "_coverage_started_at") continue;
            copy[key] = value?.DeepClone();
        }
        if (checkedResult["details"] is { } details) copy["details"] = PublicPaymentDetails(details);
        return copy;
    }

    private static JsonObject PublicPaymentDetails(JsonNode details)
    {
        var data = details as JsonObject ?? new JsonObject();
        var result = new JsonObject();
        if (data["transaction"] is JsonObject transaction)
        {
            var picked = new JsonObject();
            foreach (var field in PublicTransactionFields)
            {
                if (transaction[field] is { } value) picked[field] = value.DeepClone();
            }
            result["transaction"] = picked;
        }
        result["observed_at"] = Json.Clone(data["observed_at"]);
        if (data["paid_at_source"] is { } source) result["paid_at_source"] = source.DeepClone();
        return result;
    }

    private Task<OpenReceiveHttpResponse> SwapAction(string action, string rawBody, OpenReceiveHttpRequest request, string requestId, Func<string, string, JsonObject, JsonObject, Task<JsonObject>> work, CancellationToken ct) =>
        Handle(requestId, async () =>
        {
            var body = Parse(rawBody, action, request);
            var reference = RequiredReference(body);
            var requestedHash = RequiredPaymentHash(body["payment_hash"]);
            await Guard(action, request, reference, requestedHash, ct).ConfigureAwait(false);
            var resolved = await ResolveHost(action, request, reference, body, null, ct).ConfigureAwait(false);
            var hash = SelectedPaymentHash(resolved, requestedHash);
            return Success(200, await work(reference, hash, RequiredSwapData(resolved["swap_data"]), body).ConfigureAwait(false), requestId);
        });

    private async Task<JsonObject> ResolveHost(string action, OpenReceiveHttpRequest request, string reference, JsonObject body, string? payInAsset, CancellationToken ct) =>
        await _hooks.ResolveCheckout(new ResolveCheckoutArgs(action, request.HostRequest, reference, body, payInAsset), ct).ConfigureAwait(false) ?? new JsonObject();

    private async Task Guard(string action, OpenReceiveHttpRequest request, string reference, string? paymentHash, CancellationToken ct)
    {
        await EnforceRateLimit(action, request, reference, paymentHash, ct).ConfigureAwait(false);
        await AuthorizeAction(action, request, reference, paymentHash, ct).ConfigureAwait(false);
    }

    private async Task EnforceRateLimit(string action, OpenReceiveHttpRequest request, string reference, string? paymentHash, CancellationToken ct)
    {
        if (_hooks.RateLimit is null) return;
        if (!await _hooks.RateLimit(new AuthorizeContext(action, request.HostRequest, reference, paymentHash), ct).ConfigureAwait(false))
        {
            throw new RateLimitedException();
        }
    }

    private async Task AuthorizeAction(string action, OpenReceiveHttpRequest request, string reference, string? paymentHash, CancellationToken ct)
    {
        if (await _hooks.Authorize(new AuthorizeContext(action, request.HostRequest, reference, paymentHash), ct).ConfigureAwait(false)) return;
        throw new ForbiddenException(
            "Not authorized for this action. The application's authorize hook denied it; if this is unexpected, "
            + "check that the payer's session reaches the checkout routes. https://openreceive.org/guides/authorization.md");
    }

    private async Task Commit(JsonObject checkout, JsonObject? swapData, OpenReceiveHttpRequest request, CancellationToken ct)
    {
        try
        {
            var clientIp = _hooks.ClientIp?.Invoke(request.HostRequest);
            await _hooks.OnCheckoutCreated(new CheckoutCreatedEvent(
                Json.String(checkout["reference"]) ?? "",
                Json.String(checkout["payment_hash"]) ?? "",
                Json.Clone(checkout),
                swapData is null ? null : Json.Clone(swapData),
                clientIp), ct).ConfigureAwait(false);
        }
        catch (OpenReceiveHttpException)
        {
            // Meaningful repository refusals ("already paid", live attempt) pass through untouched.
            throw;
        }
        catch (Exception e) when (e is not OperationCanceledException || !ct.IsCancellationRequested)
        {
            ReportUnexpectedError(e, "commit");
            throw new ConflictException("The host did not accept this payment attempt; payer instructions were withheld.");
        }
    }

    private async Task<OpenReceiveHttpResponse> Handle(string requestId, Func<Task<OpenReceiveHttpResponse>> work)
    {
        try
        {
            return await work().ConfigureAwait(false);
        }
        catch (Exception e)
        {
            return ErrorResponse(e, requestId);
        }
    }

    /// <summary>Class and request id only — never the message, which could quote bodies, NWC URIs, invoices or preimages.</summary>
    private void ReportUnexpectedError(Exception error, string requestId)
    {
        try
        {
            _logger?.LogError("[openreceive] unexpected {Type} (request_id={RequestId}) at {Site}", error.GetType().FullName, requestId, error.TargetSite?.DeclaringType?.FullName + "." + error.TargetSite?.Name);
        }
        catch (Exception)
        {
            // Diagnostics never affect the response.
        }
    }

    /// <summary>
    /// The checks that need no host data and no database: Sec-Fetch-Site, Content-Type, the body
    /// cap, the JSON parse, the route's declared fields and its required payer fields. The router
    /// runs them BEFORE the opportunistic reconcile pass (the JS handler's order), so an
    /// anonymous garbage POST is refused without a database read, a gate claim or a wallet scan.
    /// The route then runs the same checks again on the same body.
    /// </summary>
    internal static void Precheck(string rawBody, string action, OpenReceiveHttpRequest request)
    {
        var body = Parse(rawBody, action, request);
        RequiredReference(body);
        switch (action)
        {
            case "payment.check" or "swap.read" or "swap.refund":
                RequiredPaymentHash(body["payment_hash"]);
                break;
            case "swap.quote" or "swap.create":
                Required(body["pay_in_asset"], "pay_in_asset");
                break;
        }
    }

    private static JsonObject Parse(string raw, string route, OpenReceiveHttpRequest request)
    {
        AssertNotCrossSite(request);
        AssertJsonContentType(request);
        if (Encoding.UTF8.GetByteCount(raw) > MaxBodyBytes) throw new PayloadTooLargeException();
        JsonObject value;
        if (raw.Trim().Length == 0)
        {
            value = new JsonObject();
        }
        else
        {
            try
            {
                value = JsonNode.Parse(raw) as JsonObject ?? throw new ValidationException("Request body must be a JSON object.");
                // Materialize now so a duplicate key fails here, as a 400.
                _ = value.Count;
            }
            catch (ValidationException)
            {
                throw;
            }
            catch (Exception)
            {
                throw new ValidationException("Request body must be a JSON object.");
            }
        }
        AssertDeclaredFields(value, route);
        return value;
    }

    /// <summary>Body-bearing routes accept application/json only, checked before authorize or any host hook: the CSRF-equivalent on cookie-authenticated mounts.</summary>
    private static void AssertJsonContentType(OpenReceiveHttpRequest request)
    {
        var contentType = request.Header("content-type") ?? "";
        if (contentType.Split(';')[0].Trim().Equals("application/json", StringComparison.OrdinalIgnoreCase)) return;
        throw new UnsupportedMediaTypeException();
    }

    /// <summary>A forged request from another site is always <c>Sec-Fetch-Site: cross-site</c>; same-site and an absent header pass.</summary>
    private static void AssertNotCrossSite(OpenReceiveHttpRequest request)
    {
        if ((request.Header("sec-fetch-site") ?? "").Trim().Equals("cross-site", StringComparison.OrdinalIgnoreCase))
        {
            throw new ForbiddenException("Cross-site requests are not accepted.");
        }
    }

    private static void AssertDeclaredFields(JsonObject body, string route)
    {
        if (!RouteBodyFields.TryGetValue(route, out var allowed)) return;
        // A payer-supplied amount is the one undeclared field worth naming.
        if (body.ContainsKey("amount") || body.ContainsKey("amount_msats"))
        {
            throw new ValidationException("This route does not accept a payer-supplied amount; the host resolves its order price.");
        }
        foreach (var (key, _) in body)
        {
            if (!allowed.Contains(key)) throw new ValidationException($"Unexpected request field for this route: {key}.");
        }
    }

    private static string Required(JsonNode? value, string field)
    {
        var text = Json.ScalarText(value)?.Trim() ?? "";
        if (text.Length == 0) throw new ValidationException($"{field} is required.");
        return text;
    }

    private static string RequiredReference(JsonObject body)
    {
        var reference = Required(body["reference"], "reference");
        if (reference.EnumerateRunes().Count() > MaxReferenceLength) throw new ValidationException($"reference must be {MaxReferenceLength} characters or fewer.");
        return reference;
    }

    /// <summary>The body's memo. One that is not a string counts as no memo, as in the other engines.</summary>
    private static string? ValidatedMemo(JsonObject body)
    {
        if (Json.String(body["memo"]) is not { } memo) return null;
        if (memo.EnumerateRunes().Count() > MaxMemoLength) throw new ValidationException($"memo must be {MaxMemoLength} characters or fewer.");
        return memo;
    }

    /// <summary>The invoice description: an explicit body memo wins, otherwise the host's display string.</summary>
    private static JsonNode? MintMemo(JsonObject body, JsonObject resolved)
    {
        var memo = ValidatedMemo(body);
        var chosen = memo is null || memo.Trim().Length == 0 ? ResolvedDescription(resolved) : memo;
        return chosen is null ? null : JsonValue.Create(chosen);
    }

    /// <summary>What the payer is buying, in the host's own words; never read from a request body. Blank is absent.</summary>
    private static string? ResolvedDescription(JsonObject resolved) =>
        Json.String(resolved["description"])?.Trim() is { Length: > 0 } description ? description : null;

    private JsonObject RequiredAmount(JsonObject resolved)
    {
        // A host order without an amount is a host-integration bug, not a payer mistake.
        if (resolved["amount"] is not JsonObject amount) throw new InternalHostException("The host resolved this order without an amount.");
        try
        {
            if (amount.ContainsKey("sats"))
            {
                Money.DirectToMsats("SATS", amount["sats"]);
            }
            else
            {
                var currency = (Json.ScalarText(amount["currency"]) ?? "").ToUpperInvariant();
                if (currency is "BTC" or "SAT" or "SATS") Money.DirectToMsats(currency, amount["value"]);
                else if (!Service.PriceCurrencies.Contains(currency)) throw new ArgumentException("unconfigured currency");
                else Money.Decimal(Money.DecimalText(amount["value"], "amount.value"), "amount.value");
            }
        }
        catch (Exception)
        {
            throw new InternalHostException("The host resolved this order with an invalid amount.");
        }
        return Json.Clone(amount);
    }

    private static string RequiredPaymentHash(JsonNode? value)
    {
        var hash = Required(value, "payment_hash").ToLowerInvariant();
        if (!LowerHex64().IsMatch(hash)) throw new ValidationException("payment_hash must be 64 hexadecimal characters.");
        return hash;
    }

    private static JsonObject RequiredSwapData(JsonNode? value) => value switch
    {
        null => throw new NotFoundException("The host order has no swap data."),
        JsonObject data => Json.Clone(data),
        _ => throw new ValidationException("The host order's swap data is not a valid swap_data object."),
    };

    private static string SelectedPaymentHash(JsonObject resolved, string requestedHash)
    {
        var selected = HostPaymentHash(resolved["payment_hash"]);
        if (selected == requestedHash) return selected;
        throw new NotFoundException("The selected payment attempt does not belong to this order.");
    }

    /// <summary>A hash the HOST resolver returned: missing or malformed is a host bug (500), never payer input.</summary>
    private static string HostPaymentHash(JsonNode? value)
    {
        var hash = Json.String(value)?.Trim().ToLowerInvariant();
        if (hash is not null && LowerHex64().IsMatch(hash)) return hash;
        throw new InternalHostException("The host resolver returned a missing or malformed payment hash for this reference.");
    }

    private static JsonObject CommittedCheckout(string reference, JsonObject resolved)
    {
        if (resolved["checkout"] is not JsonObject data) throw new ConflictException("The host payment attempt has no checkout snapshot.");
        string hash, selected, checkoutReference;
        try
        {
            hash = HostPaymentHash(data["payment_hash"]);
            selected = HostPaymentHash(resolved["payment_hash"]);
            checkoutReference = Required(data["reference"], "reference");
        }
        catch (ValidationException)
        {
            throw new ConflictException("The selected payment attempt is not a reusable pending checkout.");
        }
        if (hash != selected || checkoutReference != reference) throw new ConflictException("The selected payment attempt is not a reusable pending checkout.");
        return Json.Clone(data);
    }

    private static OpenReceiveHttpResponse Success(int status, JsonObject body, string requestId) => new(status, Headers(requestId), body);

    private static Dictionary<string, string> Headers(string requestId) => new(StringComparer.OrdinalIgnoreCase)
    {
        ["content-type"] = "application/json; charset=utf-8",
        ["x-request-id"] = requestId,
    };
}
