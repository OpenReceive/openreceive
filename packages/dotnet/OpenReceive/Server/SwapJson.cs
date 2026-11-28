using System.Text.Json.Nodes;
using OpenReceive.Nwc;
using OpenReceive.Support;
using OpenReceive.Swaps;

namespace OpenReceive.Server;

/// <summary>
/// The snake_case JSON forms of the kernel's typed swap and wallet records, as they are
/// persisted in <c>swap_data</c> / <c>checkout_data</c> and served on the wire.
/// <see cref="ToJson(SwapOrder)"/> includes the server-only provider_token: it goes into
/// swap_data and nowhere else.
/// </summary>
public static class SwapJson
{
    public static JsonObject ToJson(SwapOrder order)
    {
        var o = new JsonObject
        {
            ["provider"] = order.Provider,
            ["provider_order_id"] = order.ProviderOrderId,
            ["provider_token"] = order.ProviderToken,
            ["pay_in_asset"] = order.PayInAsset,
            ["deposit_address"] = order.DepositAddress,
            ["deposit_amount"] = order.DepositAmount,
            ["expires_at"] = order.ExpiresAt,
            ["state"] = order.State,
        };
        if (order.DepositMemo is not null) o["deposit_memo"] = order.DepositMemo;
        if (order.DepositTxId is not null) o["deposit_tx_id"] = order.DepositTxId;
        if (order.PayoutTxId is not null) o["payout_tx_id"] = order.PayoutTxId;
        if (order.RefundTxId is not null) o["refund_tx_id"] = order.RefundTxId;
        if (order.Attention is { } attention) o["attention"] = attention;
        if (order.AttentionReason is not null) o["attention_reason"] = order.AttentionReason;
        if (order.RefundReason is not null) o["refund_reason"] = order.RefundReason;
        if (order.DepositReceivedAmount is not null) o["deposit_received_amount"] = order.DepositReceivedAmount;
        if (order.RefundAmount is not null) o["refund_amount"] = order.RefundAmount;
        if (order.EmergencyRepeat is { } repeat) o["emergency_repeat"] = repeat;
        if (order.Fee is { } fee) o["fee"] = FeeJson(fee);
        return o;
    }

    /// <summary>A persisted provider order back as the kernel record; missing optional fields stay absent.</summary>
    public static SwapOrder FromJson(JsonObject o) => new()
    {
        Provider = Json.String(o["provider"]) ?? "",
        ProviderOrderId = Json.ScalarText(o["provider_order_id"]) ?? "",
        ProviderToken = Json.String(o["provider_token"]) ?? "",
        PayInAsset = Json.String(o["pay_in_asset"]) ?? "",
        DepositAddress = Json.String(o["deposit_address"]) ?? "",
        DepositMemo = Json.String(o["deposit_memo"]),
        DepositAmount = Json.ScalarText(o["deposit_amount"]) ?? "",
        ExpiresAt = Json.Long(o["expires_at"]) ?? 0,
        State = Json.String(o["state"]) ?? "awaiting_deposit",
        DepositTxId = Json.String(o["deposit_tx_id"]),
        PayoutTxId = Json.String(o["payout_tx_id"]),
        RefundTxId = Json.String(o["refund_tx_id"]),
        Attention = Json.Bool(o["attention"]),
        AttentionReason = Json.String(o["attention_reason"]),
        RefundReason = Json.String(o["refund_reason"]),
        DepositReceivedAmount = Json.ScalarText(o["deposit_received_amount"]),
        RefundAmount = Json.ScalarText(o["refund_amount"]),
        EmergencyRepeat = Json.Bool(o["emergency_repeat"]),
        Fee = o["fee"] is JsonObject fee
            ? new SwapFee(Json.String(fee["currency"]) ?? "", Json.ScalarText(fee["pay_in_fiat"]) ?? "", Json.ScalarText(fee["payout_fiat"]) ?? "")
            : null,
    };

    public static JsonObject FeeJson(SwapFee fee) => new()
    {
        ["currency"] = fee.Currency,
        ["pay_in_fiat"] = fee.PayInFiat,
        ["payout_fiat"] = fee.PayoutFiat,
    };

    /// <summary>A normalized wallet transaction as the snake_case object the wire and the vectors describe; absent fields omitted.</summary>
    public static JsonObject TransactionJson(NwcTransaction t)
    {
        var o = new JsonObject();
        if (t.Type is not null) o["type"] = t.Type;
        if (t.Invoice is not null) o["invoice"] = t.Invoice;
        if (t.PaymentHash is not null) o["payment_hash"] = t.PaymentHash;
        if (t.AmountMsats is { } amount) o["amount_msats"] = amount;
        if (t.TransactionState is not null) o["transaction_state"] = t.TransactionState;
        if (t.State is not null) o["state"] = t.State;
        if (t.CreatedAt is { } createdAt) o["created_at"] = createdAt;
        if (t.ExpiresAt is { } expiresAt) o["expires_at"] = expiresAt;
        if (t.SettledAt is { } settledAt) o["settled_at"] = settledAt;
        if (t.Preimage is not null) o["preimage"] = t.Preimage;
        if (t.Description is not null) o["description"] = t.Description;
        if (t.DescriptionHash is not null) o["description_hash"] = t.DescriptionHash;
        if (t.FeesPaidMsats is { } fees) o["fees_paid_msats"] = fees;
        return o;
    }
}
