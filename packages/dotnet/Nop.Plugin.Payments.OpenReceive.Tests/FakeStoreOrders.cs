using Nop.Core.Domain.Orders;
using Nop.Core.Domain.Payments;
using Nop.Plugin.Payments.OpenReceive.Services;

namespace Nop.Plugin.Payments.OpenReceive.Tests;

/// <summary>nopCommerce's orders in memory, with its CanMarkOrderAsPaid rule and a switch to fail the next mark-paid.</summary>
public sealed class FakeStoreOrders : IStoreOrders
{
    private readonly object _gate = new();

    public Dictionary<int, Order> Orders { get; } = new();
    public Dictionary<int, List<string>> Notes { get; } = new();
    public List<string> Warnings { get; } = new();
    public int? CurrentCustomerId { get; set; }
    public string PrimaryCurrency { get; set; } = "USD";
    public int MarkPaidCalls { get; private set; }
    public int FailNextMarkPaid { get; set; }

    public Order Add(Order order)
    {
        lock (_gate) Orders[order.Id] = order;
        return order;
    }

    public Task<Order?> FindAsync(int orderId)
    {
        lock (_gate) return Task.FromResult(Orders.GetValueOrDefault(orderId));
    }

    public Task<IList<Order>> FindManyAsync(int[] orderIds)
    {
        lock (_gate) return Task.FromResult<IList<Order>>(orderIds.Where(Orders.ContainsKey).Select(id => Orders[id]).ToList());
    }

    public Task<int?> CurrentCustomerIdAsync() => Task.FromResult(CurrentCustomerId);

    public Task<string?> PrimaryCurrencyCodeAsync() => Task.FromResult<string?>(PrimaryCurrency);

    public Task<IReadOnlyList<string>> StoreCurrencyCodesAsync() => Task.FromResult<IReadOnlyList<string>>(new[] { PrimaryCurrency, "EUR", "AUD" });

    public Task<IReadOnlyList<string>> NotesAsync(int orderId)
    {
        lock (_gate) return Task.FromResult<IReadOnlyList<string>>(Notes.GetValueOrDefault(orderId)?.ToList() ?? new List<string>());
    }

    public Task AddNoteAsync(Order order, string note)
    {
        lock (_gate)
        {
            if (!Notes.TryGetValue(order.Id, out var list)) Notes[order.Id] = list = new List<string>();
            list.Add(note);
        }
        return Task.CompletedTask;
    }

    // nopCommerce's OrderProcessingService.CanMarkOrderAsPaid.
    public bool CanMarkPaid(Order order) =>
        order.OrderStatus != OrderStatus.Cancelled && order.PaymentStatus is not (PaymentStatus.Paid or PaymentStatus.Refunded or PaymentStatus.Voided);

    public Task MarkPaidAsync(Order order, string paymentHash)
    {
        lock (_gate)
        {
            MarkPaidCalls++;
            if (FailNextMarkPaid > 0)
            {
                FailNextMarkPaid--;
                throw new InvalidOperationException("the store's database is unavailable");
            }
            if (!CanMarkPaid(order)) throw new InvalidOperationException("You can't mark this order as paid");
            order.CaptureTransactionId = paymentHash;
            order.PaymentStatus = PaymentStatus.Paid;
            order.PaidDateUtc = DateTime.UtcNow;
            order.OrderStatus = OrderStatus.Processing;
        }
        return Task.CompletedTask;
    }

    public Task WarningAsync(string message, Exception? exception = null)
    {
        lock (_gate) Warnings.Add(message);
        return Task.CompletedTask;
    }
}
