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
/// </summary>
public static class Completion
{
    /// <summary>One completion at a time in this process; the order is re-read under it.</summary>
    private static readonly SemaphoreSlim Gate = new(1, 1);

    public static string PaidNote(string paymentHash) => $"Bitcoin Lightning payment settled (OpenReceive). Payment hash: {paymentHash}";

    public static string LeftAloneNote(string paymentHash) => $"Bitcoin Lightning payment settled (OpenReceive), but the order could no longer be marked paid, so it was left as it is. Payment hash: {paymentHash}";

    /// <summary>Marks the order paid for <paramref name="paymentHash"/>; true when this call marked it.</summary>
    public static async Task<bool> CompleteAsync(IStoreOrders orders, int orderId, string paymentHash, CancellationToken cancellationToken = default)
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
                    if (await CompleteAsync(orders, order.Id, byId[order.Id], cancellationToken).ConfigureAwait(false)) completed++;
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
