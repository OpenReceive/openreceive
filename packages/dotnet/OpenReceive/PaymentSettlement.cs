using System.Text.Json.Nodes;
using OpenReceive.Storage;

namespace OpenReceive;

/// <summary>
/// Passed to the host's <c>OnPaidAsync</c> inside the settlement transaction, only for the
/// reference's first settled attempt. <see cref="Session"/> is the transaction the settlement
/// is being written in: statements run through it (or through a command bound to its
/// <c>Connection</c> and <c>Transaction</c>) commit together with the payment record, and a
/// throw rolls both back for the next pass. <c>AfterPaidAsync</c> receives the same values
/// with no session, after the commit.
/// </summary>
public sealed record PaymentSettlement(
    string Reference,
    string PaymentHash,
    long PaidAt,
    JsonObject? Details,
    DbSession? Session = null)
{
    public override string ToString() => $"PaymentSettlement {{ Reference = {Reference}, PaymentHash = {PaymentHash}, PaidAt = {PaidAt} }}";
}
