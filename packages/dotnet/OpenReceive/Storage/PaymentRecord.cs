using System.Text.Json.Nodes;
using OpenReceive.Support;

namespace OpenReceive.Storage;

/// <summary>
/// One <c>openreceive_payments</c> row. <see cref="SwapData"/> is server-only provider
/// recovery data: the service reads it, and it is NEVER part of <see cref="ToPublicJson"/>,
/// the shape that reaches responses and logs.
/// </summary>
public sealed record PaymentRecord(
    string Reference,
    string PaymentHash,
    string Status,
    string? StatusReason,
    long? PaidAt,
    long ExpiresAt,
    long CreatedAt,
    long InsertedAt,
    JsonObject Checkout,
    JsonObject? SwapData,
    string? ClientIp)
{
    public bool IsSwap => SwapData is { Count: > 0 };

    /// <summary>The swap's pay-in asset from the persisted provider order, or null for a Lightning attempt.</summary>
    public string? SwapPayInAsset => Json.String(SwapData?["provider_order"]?["pay_in_asset"]);

    /// <summary>Public shape (no swap_data).</summary>
    public JsonObject ToPublicJson() => new()
    {
        ["reference"] = Reference,
        ["payment_hash"] = PaymentHash,
        ["status"] = Status,
        ["status_reason"] = StatusReason,
        ["paid_at"] = PaidAt,
        ["expires_at"] = ExpiresAt,
        ["created_at"] = CreatedAt,
        ["checkout"] = Checkout.DeepClone(),
    };

    /// <summary>Never prints swap_data or the checkout snapshot.</summary>
    public override string ToString() => $"PaymentRecord {{ Reference = {Reference}, PaymentHash = {PaymentHash}, Status = {Status} }}";
}

/// <summary>A pending attempt as the reconcile scheduler sees it.</summary>
public sealed record PendingAttempt(string PaymentHash, long CreatedAt, string CreatedAtSource, long ExpiresAt)
{
    public JsonObject ToJson() => new()
    {
        ["payment_hash"] = PaymentHash,
        ["created_at"] = CreatedAt,
        ["created_at_source"] = CreatedAtSource,
        ["expires_at"] = ExpiresAt,
    };

    public static PendingAttempt FromJson(JsonNode? node)
    {
        var o = node as JsonObject ?? throw new InvalidOperationException("reconciliation window attempt must be an object");
        return new PendingAttempt(
            Json.String(o["payment_hash"]) ?? throw new InvalidOperationException("attempt payment_hash missing"),
            Json.Long(o["created_at"]) ?? 0,
            Json.String(o["created_at_source"]) ?? "host",
            Json.Long(o["expires_at"]) ?? 0);
    }
}

/// <summary>The durable reconcile gate claim: the owner token and its saved scheduler.</summary>
public sealed record ReconcileGateClaim(string Token, JsonObject Scheduler);
