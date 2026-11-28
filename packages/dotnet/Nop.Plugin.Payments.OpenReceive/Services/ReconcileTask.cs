using Nop.Services.ScheduleTasks;
using OpenReceive.Server;

namespace Nop.Plugin.Payments.OpenReceive.Services;

/// <summary>
/// The settlement backstop, as a nopCommerce scheduled task (System → Schedule tasks, every
/// five minutes by default): one gated wallet scan for the payments still pending, then the
/// repair of orders whose payment settled but that still show awaiting payment. A customer
/// who closes the pay page before the payment settles still gets the order marked paid.
/// With no wallet code saved yet it does nothing.
/// </summary>
public class ReconcileTask(StoreRuntime runtime, IStoreOrders orders) : IScheduleTask
{
    public async Task ExecuteAsync()
    {
        if (!(await runtime.CodesAsync()).Configured) return;
        try
        {
            await runtime.ReconcileAsync(orders);
        }
        catch (Exception e)
        {
            // nopCommerce logs a task's exception with its message; keep any code out of it.
            throw new InvalidOperationException("OpenReceive reconcile failed: " + Reconciler.SanitizeFailureMessage(e));
        }
    }
}
