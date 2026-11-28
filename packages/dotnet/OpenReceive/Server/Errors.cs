using OpenReceive.Nwc;

namespace OpenReceive.Server;

/// <summary>
/// Base of every server-layer error: an HTTP status plus a canonical code from
/// spec/schemas/error.schema.json, so the request handler maps it to an error body
/// directly. Anything else that escapes a route is redacted to an opaque 500.
/// </summary>
public class OpenReceiveHttpException : Exception
{
    public int Status { get; }
    public string Code { get; }
    public bool? Retryable { get; }
    public int? RetryAfterSeconds { get; }

    public OpenReceiveHttpException(int status, string code, string message, bool? retryable = null, int? retryAfterSeconds = null, Exception? inner = null)
        : base(message, inner)
    {
        Status = status;
        Code = code;
        Retryable = retryable;
        RetryAfterSeconds = retryAfterSeconds;
    }
}

/// <summary>400: the payer's request is malformed.</summary>
public sealed class ValidationException(string message = "Invalid request.") : OpenReceiveHttpException(400, "INVALID_REQUEST", message);

/// <summary>403: the host's authorize hook (or the cross-site gate) refused the request.</summary>
public sealed class ForbiddenException(string message = "Forbidden.") : OpenReceiveHttpException(403, "FORBIDDEN", message);

public sealed class NotFoundException(string message = "Not found.") : OpenReceiveHttpException(404, "NOT_FOUND", message);

public sealed class MethodNotAllowedException(string message = "This OpenReceive route does not support that HTTP method.")
    : OpenReceiveHttpException(405, "INVALID_REQUEST", message);

/// <summary>409: already paid, a live attempt on the same rail, or a refused commit.</summary>
public sealed class ConflictException(string message = "Conflict.") : OpenReceiveHttpException(409, "CONFLICT", message);

public sealed class PayloadTooLargeException(string message = "Request body is too large.") : OpenReceiveHttpException(413, "INVALID_REQUEST", message);

public sealed class UnsupportedMediaTypeException(string message = "Request content type must be application/json.")
    : OpenReceiveHttpException(415, "INVALID_REQUEST", message);

/// <summary>429: a rate limit refused a mint. A host's own limiter throws this with its own words.</summary>
public sealed class RateLimitedException(string message = "Too many requests.")
    : OpenReceiveHttpException(429, "RATE_LIMITED", message, retryable: true, retryAfterSeconds: 60);

/// <summary>500 that names a host-integration bug (a resolver without an amount, a malformed hash).</summary>
public sealed class InternalHostException(string message = "Internal server error.") : OpenReceiveHttpException(500, "INTERNAL", message);

public sealed class NotImplementedHttpException(string message = "Not implemented.") : OpenReceiveHttpException(501, "NOT_IMPLEMENTED", message);

/// <summary>502: the wallet broke the receive-checkout contract after it minted.</summary>
public sealed class WalletContractException(string message = "Wallet violated the receive-checkout contract.")
    : OpenReceiveHttpException(502, "UNSUPPORTED_METHOD", message);

/// <summary>503: the payment rows could not be written, so payer instructions were withheld.</summary>
public sealed class HostPersistenceException(string message = "Payment storage is unavailable; payer instructions were withheld. Please retry.")
    : OpenReceiveHttpException(503, "INTERNAL", message, retryable: true);

/// <summary>Generic service error with an explicit status and canonical code.</summary>
public sealed class ServiceException(int status, string code, string message, bool? retryable = null)
    : OpenReceiveHttpException(status, code, message, retryable);

/// <summary>
/// A wallet or relay failure normalized per the error-normalization vectors: canonical code
/// and retryable, 503 when retryable and 502 otherwise.
/// </summary>
public sealed class WalletFailureException : OpenReceiveHttpException
{
    public WalletFailureException(NwcWalletError error, Exception? inner = null)
        : base(error.Retryable ? 503 : 502, error.Code, error.Message, error.Retryable, inner: inner)
    {
    }
}

/// <summary>A configuration the engine cannot run with (missing NWC_URI, an invalid code, an unmigrated database).</summary>
public sealed class ConfigurationException(string message, Exception? inner = null) : Exception(message, inner);

/// <summary>Boot-time refusal: the configured NWC connection advertises spend methods.</summary>
public sealed class SpendCapableWalletException(IReadOnlyList<string> methods) : Exception(
    "This NWC connection is NOT receive-only.\n"
    + $"The wallet info event advertises spend method(s): {string.Join(", ", methods)}.\n"
    + "A leaked spend-capable NWC code lets an attacker drain the wallet, so OpenReceive refuses to boot with it.\n"
    + $"Get a receive-only NWC code here: {NwcUri.CodeHelpUrl}\n"
    + "If this wallet cannot mint a receive-only code and you accept the risk, set "
    + "AllowSpendCapableWallet = true (or OPENRECEIVE_ALLOW_SPEND_CAPABLE_NWC=true).")
{
    public IReadOnlyList<string> Methods { get; } = methods;
}

/// <summary>Boot-time refusal: the connection could not be cleared for receive checkout. InnerException is the read failure, when there was one.</summary>
public sealed class WalletPreflightException(string reason, Exception? inner = null) : Exception(
    $"OpenReceive wallet preflight failed: {reason} Use a receive-only NWC connection advertising "
    + $"make_invoice and list_transactions. Get one here: {NwcUri.CodeHelpUrl}", inner);
