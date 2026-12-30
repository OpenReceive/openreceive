using System.Globalization;
using Nop.Core.Domain.Payments;
using OpenReceive.Storage;

namespace Nop.Plugin.Payments.OpenReceive.Services;

/// <summary>
/// Marks a nopCommerce order paid once its Lightning payment settled. This runs AFTER the
/// engine's settlement transaction committed (the host's AfterPaid), through nopCommerce's own
/// services, never inside the engine's transaction: nopCommerce writes through linq2db on its
/// own connection, which the engine's ADO.NET transaction cannot include. So the engine's
/// settled row commits first and is the durable record; this step is idempotent and is
/// retried by <see cref="RepairAsync"/> (the scheduled task and every pay page view) until
/// the order shows paid. An order someone moved to Cancelled first is left as it is, with
/// a note naming the payment.
/// <para>
/// A store can change a pending order after its invoice exists (an admin edits the total, a
/// plugin adds a fee), and the earlier invoice stays payable in the wallet until it expires.
/// So a payment marks an order paid only when its invoice was made for what the order costs
/// at that moment, amount and currency both, compared under the same gate as the write.
/// Otherwise the order stays awaiting payment with a note for the owner, and nothing marks
/// it paid for that payment later.
/// </para>
/// </summary>
public static class Completion
{
    /// <summary>One completion at a time in this process; the order is re-read under it.</summary>
    private static readonly SemaphoreSlim Gate = new(1, 1);

    public static string PaidNote(string paymentHash) => $"Bitcoin Lightning payment settled (OpenReceive). Payment hash: {paymentHash}";

    public static string LeftAloneNote(string paymentHash) => $"Bitcoin Lightning payment settled (OpenReceive), but the order could no longer be marked paid, so it was left as it is. Payment hash: {paymentHash}";

    private const string OtherTotalLead = "A Bitcoin Lightning payment arrived for this order (OpenReceive), but its invoice was made for ";

    /// <summary>The order note for a paid invoice that was made for another price than the order has now.</summary>
    public static string OtherTotalNote(string paymentHash, string paid, string now) =>
        $"{OtherTotalLead}{paid} and the order now costs {now}. The order was left awaiting payment. The money is in your wallet: settle the difference with the customer and mark the order paid, or refund the payment. Payment hash: {paymentHash}";

    /// <summary>Whether a note is <see cref="OtherTotalNote"/> for this payment, whatever prices it names.</summary>
    public static bool IsOtherTotalNote(string note, string paymentHash) =>
        note.StartsWith(OtherTotalLead, StringComparison.Ordinal) && note.EndsWith("Payment hash: " + paymentHash, StringComparison.Ordinal);

    /// <summary>
    /// Marks the order paid for <paramref name="paymentHash"/>; true when this call marked it.
    /// <paramref name="database"/> is where the engine keeps the attempt, which says what the
    /// paid invoice was made for.
    /// </summary>
    public static async Task<bool> CompleteAsync(IStoreOrders orders, IOpenReceiveDatabase database, int orderId, string paymentHash, CancellationToken cancellationToken = default)
    {
        await Gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var order = await orders.FindAsync(orderId).ConfigureAwait(false);
            if (!OrderRules.IsOurs(order))
            {
                await orders.WarningAsync($"OpenReceive: payment {paymentHash} settled for order {orderId}, which is missing, deleted or now uses another payment method. Nothing was changed.").ConfigureAwait(false);
                return false;
            }
            if (order!.PaymentStatus == PaymentStatus.Paid) return false;
            var notes = await orders.NotesAsync(order.Id).ConfigureAwait(false);
            if (!orders.CanMarkPaid(order))
            {
                var leftAlone = LeftAloneNote(paymentHash);
                if (!notes.Contains(leftAlone))
                {
                    await orders.AddNoteAsync(order, leftAlone).ConfigureAwait(false);
                    await orders.WarningAsync($"OpenReceive: order {OrderRules.DisplayNumber(order)} was paid (payment {paymentHash}) but is {order.OrderStatus} / {order.PaymentStatus}; it was left as it is.").ConfigureAwait(false);
                }
                return false;
            }
            // Told once; the owner settles it by hand from here.
            if (notes.Any(note => IsOtherTotalNote(note, paymentHash))) return false;
            var attempt = await new SqlPaymentRepository(database).FindByPaymentHashAsync(paymentHash, cancellationToken).ConfigureAwait(false);
            var paidFor = OrderRules.PaidPrice(attempt?.Checkout);
            var primaryCurrency = await orders.PrimaryCurrencyCodeAsync().ConfigureAwait(false);
            // The order as it is now, in the currency the invoice was made in.
            var costsNow = OrderRules.PriceIn(order, primaryCurrency, paidFor?.Currency);
            if (!OrderRules.SamePrice(paidFor, costsNow))
            {
                // Not one of the order's currencies any more: name the order's own price.
                costsNow ??= OrderRules.PriceIn(order, primaryCurrency, order.CustomerCurrencyCode) ?? OrderRules.PriceIn(order, primaryCurrency, primaryCurrency);
                await orders.AddNoteAsync(order, OtherTotalNote(paymentHash, OrderRules.PriceLabel(paidFor), OrderRules.PriceLabel(costsNow))).ConfigureAwait(false);
                await orders.WarningAsync($"OpenReceive: order {OrderRules.DisplayNumber(order)} was paid (payment {paymentHash}) with an invoice made for {OrderRules.PriceLabel(paidFor)}, and the order now costs {OrderRules.PriceLabel(costsNow)}; it was left awaiting payment.").ConfigureAwait(false);
                return false;
            }
            var paid = PaidNote(paymentHash);
            if (!notes.Contains(paid)) await orders.AddNoteAsync(order, paid).ConfigureAwait(false);
            await orders.MarkPaidAsync(order, paymentHash).ConfigureAwait(false);
            return true;
        }
        finally
        {
            Gate.Release();
        }
    }

    /// <summary>
    /// The first settled payment of each order settled in the last
    /// <see cref="OpenReceiveDefaults.RepairLookbackDays"/> days, newest first.
    /// </summary>
    public static async Task<IReadOnlyList<(int OrderId, string PaymentHash)>> SettledPaymentsAsync(IOpenReceiveDatabase database, long now, string? reference = null, CancellationToken cancellationToken = default)
    {
        var since = now - OpenReceiveDefaults.RepairLookbackDays * 86_400L;
        await using var connection = await database.OpenConnectionAsync(cancellationToken).ConfigureAwait(false);
        var session = new DbSession(connection, null, database.Dialect);
        var sql = $"SELECT reference, payment_hash FROM {PaymentsSchema.DefaultTable} WHERE status = 'settled' AND status_reason IS NULL AND paid_at >= ?";
        var args = new List<object?> { new DbTimestamp(since) };
        if (reference is not null)
        {
            sql += " AND reference = ?";
            args.Add(reference);
        }
        var rows = await session.QueryAsync(sql + " ORDER BY paid_at DESC", args.ToArray(), cancellationToken).ConfigureAwait(false);
        var result = new List<(int, string)>();
        foreach (var row in rows)
        {
            if (OrderRules.OrderId(Convert.ToString(row["reference"], CultureInfo.InvariantCulture)) is { } id && row["payment_hash"] is string hash)
            {
                result.Add((id, hash));
            }
        }
        return result;
    }

    /// <summary>
    /// Completes every order whose payment settled but that nopCommerce still shows awaiting
    /// payment (an AfterPaid that failed, or a process that stopped in between). Narrowed
    /// to one order when <paramref name="orderId"/> is given (the pay page). Returns how many
    /// orders it marked paid; one order's failure does not stop the others.
    /// </summary>
    public static async Task<int> RepairAsync(IStoreOrders orders, IOpenReceiveDatabase database, long now, int? orderId = null, CancellationToken cancellationToken = default)
    {
        var settled = await SettledPaymentsAsync(database, now, orderId?.ToString(CultureInfo.InvariantCulture), cancellationToken).ConfigureAwait(false);
        if (settled.Count == 0) return 0;
        var byId = settled.GroupBy(s => s.OrderId).ToDictionary(g => g.Key, g => g.First().PaymentHash);
        var completed = 0;
        foreach (var batch in byId.Keys.Chunk(200))
        {
            foreach (var order in await orders.FindManyAsync(batch).ConfigureAwait(false))
            {
                if (!OrderRules.IsOurs(order) || order.PaymentStatus != PaymentStatus.Pending) continue;
                try
                {
                    if (await CompleteAsync(orders, database, order.Id, byId[order.Id], cancellationToken).ConfigureAwait(false)) completed++;
                }
                catch (Exception e) when (e is not OperationCanceledException)
                {
                    // The settled row and the unpaid order stay the record; the next pass tries again.
                    await orders.WarningAsync($"OpenReceive: could not mark order {OrderRules.DisplayNumber(order)} paid yet (payment {byId[order.Id]}); the next pass retries.", e).ConfigureAwait(false);
                }
            }
        }
        return completed;
    }
}
