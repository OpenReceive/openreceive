using System.Text;

namespace OpenReceive.Server;

/// <summary>
/// The mount over <see cref="RequestHandler"/>, with the same semantics as the PHP PSR-15
/// handler, the Ruby Rack app and the JS router: <see cref="KnownPaths"/> answer 405 on a
/// wrong method, the body is read only after a route matches (an unknown path stays a 404 no
/// matter how large the body is), request ids are always server-generated (<c>req_&lt;uuid&gt;</c>),
/// and every failure answers with the shared JSON error contract. Storage-aware hosts
/// (<see cref="Engine"/>) pass the reconcile hooks so every payment route first runs the
/// gated reconcile pass, and a create checks the order's unpaid attempts before it mints.
/// </summary>
public sealed class OpenReceiveRouter
{
    public static readonly IReadOnlyList<string> KnownPaths = new[] { "/checkouts/prepare", "/checkouts", "/payments/check", "/swaps/quote", "/swaps", "/swaps/status", "/swaps/refunds", "/rates" };

    private readonly Func<CancellationToken, Task<ReconcilePass>>? _opportunisticReconcile;
    private readonly Func<string, CancellationToken, Task<(string Status, long? PaidAt)?>>? _attemptStatus;
    private readonly Func<string, ReconcilePass?, CancellationToken, Task>? _earlierAttemptsUnpaid;

    public RequestHandler Handler { get; }
    public string Prefix { get; }

    public OpenReceiveRouter(
        RequestHandler handler,
        string prefix = "/openreceive",
        Func<CancellationToken, Task<ReconcilePass>>? opportunisticReconcile = null,
        Func<string, CancellationToken, Task<(string Status, long? PaidAt)?>>? attemptStatus = null,
        Func<string, ReconcilePass?, CancellationToken, Task>? earlierAttemptsUnpaid = null)
    {
        Handler = handler;
        Prefix = prefix.TrimEnd('/');
        _opportunisticReconcile = opportunisticReconcile;
        _attemptStatus = attemptStatus;
        _earlierAttemptsUnpaid = earlierAttemptsUnpaid;
    }

    public static string NewRequestId() => "req_" + Guid.NewGuid().ToString("D");

    public async Task<OpenReceiveHttpResponse> HandleAsync(OpenReceiveHttpRequest request, CancellationToken cancellationToken = default)
    {
        var requestId = NewRequestId();
        try
        {
            var path = request.Path;
            if (Prefix.Length > 0 && !(path == Prefix || path.StartsWith(Prefix + "/", StringComparison.Ordinal)))
            {
                return Handler.ErrorResponse(new NotFoundException("No OpenReceive route matched this method and path."), requestId);
            }
            var relative = path[Prefix.Length..].TrimEnd('/');
            var method = request.Method.ToUpperInvariant();
            var route = (method, relative) switch
            {
                ("POST", "/checkouts/prepare") => "prepare",
                ("POST", "/checkouts") => "create",
                ("POST", "/payments/check") => "check",
                ("POST", "/swaps/quote") => "quote",
                ("POST", "/swaps") => "swap",
                ("POST", "/swaps/status") => "status",
                ("POST", "/swaps/refunds") => "refund",
                ("GET", "/rates") => "rates",
                _ => null,
            };
            if (route is null)
            {
                Exception error = KnownPaths.Contains(relative)
                    ? new MethodNotAllowedException()
                    : new NotFoundException("No OpenReceive route matched this method and path.");
                return Handler.ErrorResponse(error, requestId);
            }
            // Unauthenticated GET /rates never consumes the wallet-scan budget.
            if (route == "rates") return await Handler.ReadRatesAsync(request.QueryString, request, requestId, cancellationToken).ConfigureAwait(false);
            // The body cap runs FIRST, then the cheap request checks (cross-site, content type,
            // JSON, required fields): an anonymous oversized or garbage POST is refused without a
            // database read, a gate claim or a wallet scan.
            var rawBody = await ReadBodyAsync(request, cancellationToken).ConfigureAwait(false);
            RequestHandler.Precheck(rawBody, route switch
            {
                "prepare" => "checkout.prepare",
                "create" => "checkout.create",
                "check" => "payment.check",
                "quote" => "swap.quote",
                "swap" => "swap.create",
                "status" => "swap.read",
                _ => "swap.refund",
            }, request);
            var pass = _opportunisticReconcile is null ? null : await _opportunisticReconcile(cancellationToken).ConfigureAwait(false);
            return route switch
            {
                "prepare" => await Handler.PrepareCheckoutAsync(rawBody, request, requestId, cancellationToken).ConfigureAwait(false),
                "create" => await Handler.CreateCheckoutAsync(rawBody, request, requestId, pass, _earlierAttemptsUnpaid, cancellationToken).ConfigureAwait(false),
                "check" => await Handler.CheckPaymentAsync(rawBody, request, requestId, pass, _attemptStatus, cancellationToken).ConfigureAwait(false),
                "quote" => await Handler.QuoteSwapAsync(rawBody, request, requestId, cancellationToken).ConfigureAwait(false),
                "swap" => await Handler.CreateSwapAsync(rawBody, request, requestId, pass, _earlierAttemptsUnpaid, cancellationToken).ConfigureAwait(false),
                "status" => await Handler.GetSwapAsync(rawBody, request, requestId, cancellationToken).ConfigureAwait(false),
                _ => await Handler.RefundSwapAsync(rawBody, request, requestId, cancellationToken).ConfigureAwait(false),
            };
        }
        catch (Exception e)
        {
            return Handler.ErrorResponse(e, requestId);
        }
    }

    /// <summary>Pre-auth body cap: an over-declared Content-Length is rejected before any read, and the read stops one byte past the cap.</summary>
    private static async Task<string> ReadBodyAsync(OpenReceiveHttpRequest request, CancellationToken cancellationToken)
    {
        if (request.ContentLength is > RequestHandler.MaxBodyBytes) throw new PayloadTooLargeException();
        var buffer = new byte[RequestHandler.MaxBodyBytes + 1];
        var total = 0;
        while (total < buffer.Length)
        {
            var read = await request.Body.ReadAsync(buffer.AsMemory(total), cancellationToken).ConfigureAwait(false);
            if (read == 0) break;
            total += read;
        }
        if (total > RequestHandler.MaxBodyBytes) throw new PayloadTooLargeException();
        return Encoding.UTF8.GetString(buffer, 0, total);
    }
}
