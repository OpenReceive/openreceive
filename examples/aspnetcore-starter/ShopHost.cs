using OpenReceive;

namespace Shop;

/// <summary>The three hooks: the only bridge between OpenReceive and this shop's orders.</summary>
public sealed class ShopHost(ShopDb db) : IOpenReceiveHost
{
    /// <summary>Only the browser that placed the order may pay for it.</summary>
    public async Task<bool> AuthorizeAsync(AuthorizeContext context, CancellationToken cancellationToken)
    {
        if (context.Request is not HttpContext http || Visitor.Read(http) is not { } visitor) return false;
        var order = await db.FindOrderAsync(context.Reference, cancellationToken);
        return order is not null && order.Visitor == visitor;
    }

    /// <summary>The price comes from the order row, never from the request; null once it is paid.</summary>
    public async Task<OpenReceivePrice?> AmountForAsync(string reference, CancellationToken cancellationToken) =>
        await db.FindOrderAsync(reference, cancellationToken) is { Paid: false } order
            ? OpenReceivePrice.Of(order.Currency, order.Amount, order.ProductName)
            : null;

    /// <summary>
    /// Runs once, inside the settlement transaction: a guarded transition on the order row,
    /// through the settlement's own session so it commits with the payment record.
    /// </summary>
    public async Task OnPaidAsync(PaymentSettlement settlement, CancellationToken cancellationToken)
    {
        await settlement.Session!.ExecuteAsync(
            "UPDATE orders SET status = 'paid', paid_at = ? WHERE id = ? AND status = 'awaiting_payment'",
            new object?[] { settlement.PaidAt, settlement.Reference },
            cancellationToken);
    }
}
