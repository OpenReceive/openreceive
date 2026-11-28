using Nop.Core;
using Nop.Core.Domain.Directory;
using Nop.Core.Domain.Orders;
using Nop.Services.Directory;
using Nop.Services.Orders;

namespace Nop.Plugin.Payments.OpenReceive.Services;

/// <summary>
/// The slice of nopCommerce the payment flow touches, so the host and the completion logic
/// are tested without a running store. <see cref="NopStoreOrders"/> is the real one: every
/// write goes through nopCommerce's own services, so its events, emails, stock and the
/// other plugins' hooks run as for any payment method.
/// </summary>
public interface IStoreOrders
{
    Task<Order?> FindAsync(int orderId);

    Task<IList<Order>> FindManyAsync(int[] orderIds);

    /// <summary>The customer behind the current request (a guest has one too), or null outside a request.</summary>
    Task<int?> CurrentCustomerIdAsync();

    Task<string?> PrimaryCurrencyCodeAsync();

    /// <summary>The primary currency and every published one.</summary>
    Task<IReadOnlyList<string>> StoreCurrencyCodesAsync();

    Task<IReadOnlyList<string>> NotesAsync(int orderId);

    Task AddNoteAsync(Order order, string note);

    /// <summary>nopCommerce's own rule (IOrderProcessingService.CanMarkOrderAsPaid).</summary>
    bool CanMarkPaid(Order order);

    /// <summary>Records the payment hash as the capture transaction and marks the order paid through nopCommerce.</summary>
    Task MarkPaidAsync(Order order, string paymentHash);

    /// <summary>A warning in nopCommerce's log (System → Log), where a merchant looks.</summary>
    Task WarningAsync(string message, Exception? exception = null);
}

public sealed class NopStoreOrders(
    IOrderService orderService,
    IOrderProcessingService orderProcessingService,
    ICurrencyService currencyService,
    CurrencySettings currencySettings,
    IWorkContext workContext,
    Nop.Services.Logging.ILogger logger,
    Microsoft.AspNetCore.Http.IHttpContextAccessor httpContextAccessor) : IStoreOrders
{
    public async Task<Order?> FindAsync(int orderId) => await orderService.GetOrderByIdAsync(orderId);

    public Task<IList<Order>> FindManyAsync(int[] orderIds) => orderService.GetOrdersByIdsAsync(orderIds);

    public async Task<int?> CurrentCustomerIdAsync()
    {
        if (httpContextAccessor.HttpContext is null) return null;
        var customer = await workContext.GetCurrentCustomerAsync();
        return customer?.Id;
    }

    public async Task<string?> PrimaryCurrencyCodeAsync() =>
        (await currencyService.GetCurrencyByIdAsync(currencySettings.PrimaryStoreCurrencyId))?.CurrencyCode;

    public async Task<IReadOnlyList<string>> StoreCurrencyCodesAsync()
    {
        var codes = new List<string>();
        if (await PrimaryCurrencyCodeAsync() is { } primary) codes.Add(primary);
        codes.AddRange((await currencyService.GetAllCurrenciesAsync()).Select(c => c.CurrencyCode));
        return codes;
    }

    public async Task<IReadOnlyList<string>> NotesAsync(int orderId) =>
        (await orderService.GetOrderNotesByOrderIdAsync(orderId)).Select(n => n.Note).ToList();

    public Task AddNoteAsync(Order order, string note) => orderService.InsertOrderNoteAsync(new OrderNote
    {
        OrderId = order.Id,
        Note = note,
        DisplayToCustomer = false,
        CreatedOnUtc = DateTime.UtcNow,
    });

    public bool CanMarkPaid(Order order) => orderProcessingService.CanMarkOrderAsPaid(order);

    public async Task MarkPaidAsync(Order order, string paymentHash)
    {
        order.CaptureTransactionId = paymentHash;
        order.CaptureTransactionResult = "Settled";
        await orderService.UpdateOrderAsync(order);
        await orderProcessingService.MarkOrderAsPaidAsync(order);
    }

    public Task WarningAsync(string message, Exception? exception = null) => logger.WarningAsync(message, exception);
}
