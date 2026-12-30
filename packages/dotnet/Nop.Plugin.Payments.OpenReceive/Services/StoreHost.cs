using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using OpenReceive;
using OpenReceive.Storage;

namespace Nop.Plugin.Payments.OpenReceive.Services;

/// <summary>
/// The engine's host contract over nopCommerce orders. The reference is the order id;
/// nopCommerce owns the order, its customer and its total.
/// <list type="bullet">
/// <item>authorize: the order is this plugin's, and the payer is its customer (signed in, or
/// the guest whose cookie placed it) or a browser that opened its pay page link (the order
/// GUID), recorded by <see cref="PaymentGrants"/>.</item>
/// <item>amountFor: the order total while nopCommerce shows it awaiting payment
/// (<see cref="OrderRules.PriceFor"/>).</item>
/// <item>onPaid: runs inside the engine's settlement transaction and writes nothing.
/// nopCommerce saves through linq2db on its own connection, which that transaction cannot
/// include, so a write there would not roll back with the payment row. The committed
/// settled row is the record.</item>
/// <item>afterPaid: marks the order paid through nopCommerce once the row committed
/// (<see cref="Completion"/>), when the paid invoice was made for what the order costs then;
/// the scheduled task and the pay page repair any order left unpaid by a failure in between.</item>
/// </list>
/// The engine is a singleton; nopCommerce's services are scoped, so each call uses the
/// current request's scope (the API route, the pay page, the scheduled task's own request)
/// or a new scope outside one.
/// </summary>
public sealed class StoreHost(IServiceProvider root, IHttpContextAccessor httpContextAccessor, Func<IReadOnlyList<string>> priceCurrencies, Func<IOpenReceiveDatabase> database) : IOpenReceiveHost, IAfterPaid
{
    public async Task<bool> AuthorizeAsync(AuthorizeContext context, CancellationToken cancellationToken)
    {
        if (OrderRules.OrderId(context.Reference) is not { } orderId) return false;
        var http = context.Request as HttpContext ?? httpContextAccessor.HttpContext;
        if (http is null) return false;
        var services = http.RequestServices;
        var orders = services.GetRequiredService<IStoreOrders>();
        var order = await orders.FindAsync(orderId).ConfigureAwait(false);
        if (!OrderRules.IsOurs(order)) return false;
        if (await orders.CurrentCustomerIdAsync().ConfigureAwait(false) is { } customerId && customerId == order!.CustomerId) return true;
        return services.GetRequiredService<PaymentGrants>().Allows(http, orderId);
    }

    public Task<OpenReceivePrice?> AmountForAsync(string reference, CancellationToken cancellationToken) => WithOrders(async orders =>
    {
        if (OrderRules.OrderId(reference) is not { } orderId) return null;
        var order = await orders.FindAsync(orderId).ConfigureAwait(false);
        return OrderRules.PriceFor(order, await orders.PrimaryCurrencyCodeAsync().ConfigureAwait(false), priceCurrencies());
    });

    /// <summary>Records nothing beyond the engine's own row; see the class summary.</summary>
    public Task OnPaidAsync(PaymentSettlement settlement, CancellationToken cancellationToken) => Task.CompletedTask;

    public Task AfterPaidAsync(PaymentSettlement settlement, CancellationToken cancellationToken) => WithOrders(async orders =>
    {
        if (OrderRules.OrderId(settlement.Reference) is { } orderId)
        {
            await Completion.CompleteAsync(orders, database(), orderId, settlement.PaymentHash, cancellationToken).ConfigureAwait(false);
        }
        return true;
    });

    private async Task<T> WithOrders<T>(Func<IStoreOrders, Task<T>> work)
    {
        if (httpContextAccessor.HttpContext?.RequestServices is { } requestServices)
        {
            return await work(requestServices.GetRequiredService<IStoreOrders>()).ConfigureAwait(false);
        }
        await using var scope = root.CreateAsyncScope();
        return await work(scope.ServiceProvider.GetRequiredService<IStoreOrders>()).ConfigureAwait(false);
    }
}
