namespace OpenReceive.Storage;

/// <summary>
/// The one-time repair for attempts a scan closed without being able to see their payment.
/// Before 0.6.10 a wallet-timed scan window ended 60 seconds after the invoice was made. A
/// wallet that lists a paid invoice by the time it was paid (Alby Hub) left a later payment
/// out of every answer, and the attempt was closed <c>expired</c>, reason
/// <c>not_found_after_expiry</c>, with the money in the wallet (issue #210).
/// <para>
/// The repair puts the newest of those attempts back to <c>pending</c> once per database. The
/// next pass asks the wallet again with the corrected window: a paid attempt settles and
/// fulfills, an unpaid one closes again. Requeueing grants nothing by itself.
/// </para>
/// <see cref="SqlPaymentRepository"/> implements it. A custom <see cref="IPaymentRepository"/>
/// may; the reconciler skips the repair for one that does not.
/// </summary>
public interface IAbsenceClosureRepair
{
    /// <summary>Whether the repair has already run on this database.</summary>
    Task<bool> AbsenceClosuresRequeuedAsync(CancellationToken cancellationToken = default);

    /// <summary>
    /// Run the repair and record that it ran. Returns how many attempts went back to pending;
    /// 0 when it had run before. Workers may call it at the same time: each attempt goes back
    /// to pending once.
    /// </summary>
    Task<int> RequeueAbsenceClosuresAsync(long now, CancellationToken cancellationToken = default);
}
