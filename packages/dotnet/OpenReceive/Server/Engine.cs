using System.Text.Json.Nodes;
using Microsoft.Extensions.Logging;
using OpenReceive.Storage;
using OpenReceive.Support;

namespace OpenReceive.Server;

/// <summary>How an <see cref="Engine"/> is composed beyond its host, repository and service.</summary>
public sealed class EngineOptions
{
    /// <summary>Request-path settlement discovery; ON by default. Disable only when a notifications worker owns scanning.</summary>
    public OpportunisticReconcileOptions OpportunisticReconcile { get; set; } = OpportunisticReconcileOptions.Default;
    /// <summary>The built-in per-IP limiter; OFF (null) by default.</summary>
    public RateLimitingOptions? RateLimiting { get; set; }
    /// <summary>A custom limiter, mutually exclusive with <see cref="RateLimiting"/>.</summary>
    public Func<AuthorizeContext, CancellationToken, Task<bool>>? RateLimit { get; set; }
    /// <summary>The framework request → client IP. The ASP.NET Core mount reads <c>HttpContext.Connection.RemoteIpAddress</c>.</summary>
    public Func<object?, string?>? ClientIp { get; set; }
    public ILogger? Logger { get; set; }
    public string Prefix { get; set; } = "/openreceive";
    /// <summary>The scan deadline for request-path passes; a test may shorten it.</summary>
    public double ScanTimeoutSeconds { get; set; } = Reconciler.ReconcileScanTimeoutSeconds;
}

/// <summary>
/// The quickstart composition (the PHP Engine / Rails Configuration twin): a host, the library
/// repository and a service become the request handler hooks, the mount with request-path
/// opportunistic reconcile, the settlement hook (write-once + OnPaid inside the transaction,
/// AfterPaid after commit), the reconciler, the notifications worker and the doctor.
/// Disposing the engine disposes its <see cref="Service"/> and so the wallet client's relay sockets.
/// </summary>
public sealed class Engine : IAsyncDisposable
{
    /// <summary>How far back an earlier attempt's invoice may have expired and still be checked before a new attempt is minted.</summary>
    private const int EarlierAttemptLookbackSeconds = 10 * 60;

    private readonly EngineOptions _options;
    private readonly ILogger? _logger;
    private readonly Func<object?, string?> _clientIp;
    private readonly Func<AuthorizeContext, CancellationToken, Task<bool>>? _rateLimit;

    public IOpenReceiveHost Host { get; }
    public IPaymentRepository Repository { get; }
    public Service Service { get; }
    public RequestHandler RequestHandler { get; }
    public Reconciler Reconciler { get; }
    public OpenReceiveRouter Router { get; }

    public Engine(IOpenReceiveHost host, IPaymentRepository repository, Service service, EngineOptions? options = null)
    {
        _options = options ?? new EngineOptions();
        _logger = _options.Logger;
        Host = host;
        Repository = repository;
        Service = service;
        // A pending row the repository cannot read is reported where the engine reports.
        if (repository is SqlPaymentRepository { Logger: null } sql) sql.Logger = _logger;
        if (_options.RateLimiting is not null && _options.RateLimit is not null)
        {
            throw new ConfigurationException("Set either RateLimiting or a custom RateLimit hook, not both: RateLimiting is the built-in per-IP limiter, RateLimit replaces it with your own policy. https://openreceive.org/guides/rate-limiting.md");
        }
        var extractor = _options.ClientIp ?? (_ => null);
        // The extracted IP is normalized into the bucket the limiter counts with, and that same bucket is stamped on committed rows.
        _clientIp = request => ClientIp.Attributed(extractor(request));
        _rateLimit = _options.RateLimiting is { } settings
            ? Server.RateLimit.BuiltIn(repository, _clientIp, settings, _logger, service.Clock)
            : _options.RateLimit;
        foreach (var warning in Doctor.PlaceholderWarnings(host)) _logger?.LogWarning("{Warning}", warning);
        Reconciler = new Reconciler(service, repository, (e, ct) => SettleAsync(e, ct), _options.OpportunisticReconcile, _logger, service.Clock, _options.ScanTimeoutSeconds);
        RequestHandler = new RequestHandler(service, new RequestHandlerHooks
        {
            Authorize = (context, ct) => host.AuthorizeAsync(context, ct),
            ResolveCheckout = ResolveCheckoutAsync,
            OnCheckoutCreated = CommitAttemptAsync,
            OnPaid = (e, ct) => SettleAsync(e, ct),
            RateLimit = _rateLimit,
            ClientIp = _clientIp,
        }, _logger);
        Router = CreateRouter(_options.Prefix);
    }

    /// <summary>
    /// A mount at <paramref name="prefix"/>: every payment route first runs the gated reconcile
    /// pass, payments/check is served from it, and a create that mints first checks the order's
    /// unpaid attempts.
    /// </summary>
    public OpenReceiveRouter CreateRouter(string prefix) => new(
        RequestHandler,
        prefix,
        ct => Reconciler.MaybeReconcileAsync(null, ct),
        (hash, ct) => Reconciler.AttemptStatusAsync(hash, ct),
        AssertEarlierAttemptsUnpaidAsync);

    public string Prefix => Router.Prefix;

    /// <summary>Disposes the service (and with it the wallet client). Safe to call more than once.</summary>
    public ValueTask DisposeAsync() => Service.DisposeAsync();

    /// <summary>One reconciliation pass (the reconcile one-shot / cron job).</summary>
    public Task<IReadOnlyList<JsonObject>> ReconcileAsync(CancellationToken cancellationToken = default) => Reconciler.ReconcileAsync(60, null, cancellationToken);

    /// <summary>The gated opportunistic pass, for host-only routes that want settlement discovery too.</summary>
    public Task<ReconcilePass> MaybeReconcileAsync(CancellationToken cancellationToken = default) => Reconciler.MaybeReconcileAsync(null, cancellationToken);

    /// <summary>The optional long-lived worker (NWC-02 listener + periodic pass).</summary>
    public NotificationsWorker NotificationsWorker(IReadOnlyDictionary<string, string?>? env = null) =>
        new(Service, Reconciler, Server.NotificationsWorker.IntervalFromEnvironment(env ?? Service.ProcessEnvironment()), _logger);

    public Task<IReadOnlyList<string>> DoctorAsync(IReadOnlyDictionary<string, string?>? env = null, Func<CancellationToken, Task<Service>>? walletCheck = null, string? mountedAt = null, CancellationToken cancellationToken = default) =>
        Doctor.ReportAsync(env ?? Service.ProcessEnvironment(), Host, walletCheck, mountedAt ?? Prefix, cancellationToken);

    /// <summary>
    /// The settlement hook shared by payments/check, the reconcile pass and notifications:
    /// write-once through the repository, OnPaid inside the settlement transaction for the
    /// first settled attempt only, then AfterPaid (when the host implements it) after COMMIT.
    /// </summary>
    public async Task<bool> SettleAsync(SettlementEvent settlement, CancellationToken cancellationToken = default)
    {
        PaymentSettlement? delivered = null;
        var fulfilled = await Repository.MarkPaidOnceAsync(settlement.PaymentHash, settlement.PaidAt, settlement.Details, async paid =>
        {
            await Host.OnPaidAsync(paid, cancellationToken).ConfigureAwait(false);
            delivered = paid;
        }, cancellationToken).ConfigureAwait(false);
        if (fulfilled && delivered is not null && Host is IAfterPaid afterPaid)
        {
            try
            {
                await afterPaid.AfterPaidAsync(delivered with { Session = null }, cancellationToken).ConfigureAwait(false);
            }
            catch (Exception e)
            {
                _logger?.LogWarning("[openreceive] afterPaid for {Reference} failed (the settlement is committed; not retried): {Error}", delivered.Reference, Reconciler.SanitizeFailureMessage(e));
            }
        }
        return fulfilled;
    }

    private async Task CommitAttemptAsync(CheckoutCreatedEvent created, CancellationToken cancellationToken)
    {
        try
        {
            await Repository.CommitAttemptAsync(created.Reference, created.PaymentHash, created.Checkout, created.SwapData, created.ClientIp, cancellationToken).ConfigureAwait(false);
        }
        catch (OpenReceiveHttpException)
        {
            throw;
        }
        catch (Exception e) when (e is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
        {
            throw new HostPersistenceException();
        }
    }

    /// <summary>
    /// Before a new attempt is minted for an order that already has unpaid ones, those are
    /// checked against the wallet, and a paid one refuses the mint as "already paid". Only a
    /// request that mints pays for this; a walk that cannot finish refuses as retryable rather
    /// than minting blind.
    /// </summary>
    private async Task AssertEarlierAttemptsUnpaidAsync(string reference, ReconcilePass? pass, CancellationToken cancellationToken)
    {
        var now = Service.Now();
        var checkedHashes = new HashSet<string>(StringComparer.Ordinal);
        if (pass?.Reason == "ran")
        {
            foreach (var check in pass.Checks) checkedHashes.Add((Json.String(check["payment_hash"]) ?? "").ToLowerInvariant());
        }
        var earlier = new List<PendingAttempt>();
        foreach (var record in await Repository.ListForReferenceAsync(reference, cancellationToken).ConfigureAwait(false))
        {
            if (record.Status != "pending" || checkedHashes.Contains(record.PaymentHash.ToLowerInvariant())) continue;
            // The invoice's own expiry, not a swap's provider deadline.
            var expiresAt = SqlPaymentRepository.SettlementExpiresAt(record.Checkout, record.PaymentHash);
            if (expiresAt + EarlierAttemptLookbackSeconds <= now) continue;
            earlier.Add(new PendingAttempt(record.PaymentHash, record.CreatedAt, Json.String(record.Checkout["created_at_source"]) ?? "host", expiresAt));
        }
        if (earlier.Count == 0) return;
        var deadline = Clocks.Monotonic() + _options.ScanTimeoutSeconds;
        bool paid;
        try
        {
            var result = await Reconciler.ReconcileAttemptsAsync(earlier, deadline, 60, cancellationToken).ConfigureAwait(false);
            paid = result.Checks.Any(c => Json.String(c["status"]) == "settled");
            // A walk the deadline cut short that found no payment cannot rule one out.
            if (!paid && !result.Complete && !result.Stalled && Clocks.Monotonic() >= deadline)
            {
                throw new TimeoutException($"the wallet history walk did not finish within {_options.ScanTimeoutSeconds} s");
            }
        }
        catch (Exception e) when (e is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
        {
            _logger?.LogWarning("[openreceive] payment.reconcile.before_mint.failed: could not check an order's earlier attempts before a new one (refused as retryable): {Error}", Reconciler.SanitizeFailureMessage(e));
            throw new OpenReceiveHttpException(503, "INTERNAL", "Could not confirm this order's earlier payment attempt. Please try again in a moment.", retryable: true);
        }
        if (paid) throw new ConflictException(SqlPaymentRepository.AlreadyPaid);
    }

    /// <summary>The host is asked only where a price is minted or quoted; status polls and refund recovery are answered from the engine's own rows.</summary>
    private async Task<JsonObject> ResolveCheckoutAsync(ResolveCheckoutArgs args, CancellationToken cancellationToken)
    {
        var action = args.Action;
        var reference = args.Reference;
        IReadOnlyList<PaymentRecord> attempts = Array.Empty<PaymentRecord>();
        PaymentRecord? paid = null;
        // Before the host is asked for a price: a host may well answer null for an order it already
        // knows is paid, and "unknown order" is the wrong thing to tell the payer who paid it.
        if (action is "checkout.prepare" or "checkout.create" or "swap.create" or "payment.check")
        {
            attempts = await Repository.ListForReferenceAsync(reference, cancellationToken).ConfigureAwait(false);
            paid = attempts.FirstOrDefault(r => r.Status == "settled");
            if (paid is not null && action == "checkout.prepare")
            {
                var receipt = PaidAttempt(paid);
                receipt["paid"] = true;
                return receipt;
            }
            if (paid is not null && action != "payment.check") throw new ConflictException(SqlPaymentRepository.AlreadyPaid);
        }
        var pricing = action is "checkout.prepare" or "swap.quote" or "checkout.create" or "swap.create";
        OpenReceivePrice? price = null;
        if (pricing)
        {
            price = await Host.AmountForAsync(reference, cancellationToken).ConfigureAwait(false);
            if (price is null) throw new NotFoundException("Unknown reference.");
        }
        var amount = price?.ToAmountJson();
        var description = price?.Description is { } d && d.Trim().Length > 0 ? d.Trim() : null;
        if (action == "checkout.prepare")
        {
            var pending = attempts.Where(r => r.Status == "pending").OrderByDescending(r => r.CreatedAt).FirstOrDefault();
            return Json.CompactObject(("amount", amount), ("description", description), ("pending_payment_hash", pending?.PaymentHash));
        }
        if (action == "swap.quote") return Json.CompactObject(("amount", amount), ("description", description));
        var requestedHash = Json.String(args.Input["payment_hash"]) is { } h && h.Trim().Length > 0 ? h : null;
        var payment = await Repository.SelectedForAsync(reference, action, requestedHash, args.PayInAsset, null, cancellationToken).ConfigureAwait(false);
        if (requestedHash is not null && payment is null) throw new NotFoundException("Payment attempt not found for this reference.");
        return Json.CompactObject(
            ("amount", amount),
            ("description", description),
            ("payment_hash", payment?.PaymentHash),
            ("checkout", payment is null ? null : Json.Clone(payment.Checkout)),
            ("swap_data", payment?.SwapData is null ? null : Json.Clone(payment.SwapData)),
            // payments/check answers it as `paid` on EVERY attempt of a paid order.
            ("paid_attempt", paid is null ? null : PaidAttempt(paid)));
    }

    /// <summary>The attempt that paid a reference, as the request handler builds <c>paid</c> from it.</summary>
    private static JsonObject PaidAttempt(PaymentRecord record) => Json.CompactObject(
        ("payment_hash", record.PaymentHash),
        ("checkout", Json.Clone(record.Checkout)),
        ("paid_at", record.PaidAt),
        ("swap", record.SwapData is not null));
}
