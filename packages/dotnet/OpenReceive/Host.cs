using System.Text.Json.Nodes;
using OpenReceive.Support;

namespace OpenReceive;

/// <summary>
/// What the host's <c>AuthorizeAsync</c> (and a custom rate-limit hook) sees: the route
/// action, the framework's own request object (the <c>HttpContext</c> under ASP.NET Core),
/// and the resource the payer named.
/// </summary>
/// <param name="Action">checkout.prepare, checkout.create, payment.check, swap.quote, swap.create, swap.read or swap.refund.</param>
public sealed record AuthorizeContext(string Action, object? Request, string Reference, string? PaymentHash = null);

/// <summary>
/// The amount a host charges for a reference: a fiat value as a decimal STRING in one of the
/// engine's configured price currencies, or whole sats, plus an optional description of what
/// the payer buys (it rides the prepare and create responses and defaults the invoice memo).
/// </summary>
public sealed record OpenReceivePrice
{
    public string? Currency { get; init; }
    public string? Value { get; init; }
    public long? Sats { get; init; }
    public string? Description { get; init; }

    /// <summary>A fiat (or BTC/SAT) price, e.g. <c>OpenReceivePrice.Of("USD", "12.00")</c>. Never a binary float.</summary>
    public static OpenReceivePrice Of(string currency, string value, string? description = null) =>
        new() { Currency = currency, Value = value, Description = description };

    public static OpenReceivePrice OfSats(long sats, string? description = null) => new() { Sats = sats, Description = description };

    /// <summary>The engine's amount object: <c>{"sats": n}</c> or <c>{"currency", "value"}</c>.</summary>
    public JsonObject ToAmountJson() => Sats is { } sats
        ? new JsonObject { ["sats"] = sats }
        : new JsonObject { ["currency"] = Currency, ["value"] = Value };
}

/// <summary>
/// The quickstart host contract: three methods plus a database handle. The engine derives
/// checkout resolution, attempt commit and settlement write-once from its own payment rows;
/// the host keeps authentication, prices and fulfillment. Implement <see cref="IAfterPaid"/>
/// too for work that must run after the settlement transaction commits (mail, events).
/// </summary>
public interface IOpenReceiveHost
{
    /// <summary>Whether the payer behind <c>context.Request</c> may perform <c>context.Action</c> on the named reference.</summary>
    Task<bool> AuthorizeAsync(AuthorizeContext context, CancellationToken cancellationToken);

    /// <summary>The amount to charge for a reference, or null for an unknown reference. Asked only where a price is minted or quoted.</summary>
    Task<OpenReceivePrice?> AmountForAsync(string reference, CancellationToken cancellationToken);

    /// <summary>
    /// Fulfill the order. Runs INSIDE the settlement transaction, once, for the reference's
    /// first settled attempt; <c>settlement.Session</c> is that transaction. A throw rolls the
    /// settlement back for the next pass.
    /// </summary>
    Task OnPaidAsync(PaymentSettlement settlement, CancellationToken cancellationToken);
}

/// <summary>Optional: runs after the settlement transaction COMMITTED, best-effort (a throw is logged, never retried).</summary>
public interface IAfterPaid
{
    Task AfterPaidAsync(PaymentSettlement settlement, CancellationToken cancellationToken);
}

/// <summary>
/// Marks a host whose <c>AuthorizeAsync</c> is still the generated allow-all placeholder:
/// anyone holding an order reference can mint invoices, poll status and request refunds for
/// it. The engine warns at boot and Doctor reports it while a host carries this marker.
/// </summary>
public interface IPlaceholderAuthorize
{
}

/// <summary>Marks a host whose <c>OnPaidAsync</c> is still the generated logging-only placeholder.</summary>
public interface IPlaceholderOnPaid
{
}

/// <summary>A host adapter that forwards to the application's own host type (for example one resolved per DI scope).</summary>
public interface IOpenReceiveHostProxy
{
    Type HostType { get; }
}
