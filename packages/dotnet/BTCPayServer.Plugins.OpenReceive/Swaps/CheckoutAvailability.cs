#nullable enable
using System.Threading.Tasks;
using Microsoft.AspNetCore.Http;

namespace BTCPayServer.Plugins.OpenReceive.Swaps;

/// <summary>
/// The swap availability for the invoice a checkout page is rendering, computed once per
/// request: both checkout extensions (the pills, the payment panel) read it, so the
/// provider is asked once per page, not once per extension. A failure here shows BTCPay's
/// own checkout without swaps (<see cref="CrashGuard"/>).
/// </summary>
public static class CheckoutAvailability
{
    private const string AvailabilityKey = "openreceive.swap.availability";
    private const string RecoveryKey = "openreceive.swap.recovery";

    public static Task<SwapAvailability?> ForRequestAsync(HttpContext http, string invoiceId, BtcPayInvoiceSource invoices, SwapService swaps) =>
        OncePerRequestAsync(http, AvailabilityKey, async () =>
        {
            var context = await invoices.LoadAsync(invoiceId, http.RequestAborted);
            return context is null ? null : await swaps.AvailabilityAsync(context, http.RequestAborted);
        });

    /// <summary>Whether this invoice has a swap to look up, for the "Payment status and refunds" link.</summary>
    public static Task<SwapRecoveryPage?> RecoveryForRequestAsync(HttpContext http, string invoiceId, SwapService swaps) =>
        OncePerRequestAsync(http, RecoveryKey, () => swaps.RecoveryAsync(invoiceId, null, 1, http.RequestAborted));

    private static async Task<T?> OncePerRequestAsync<T>(HttpContext http, string key, System.Func<Task<T?>> read) where T : class
    {
        if (http.Items.TryGetValue(key, out var cached)) return cached as T;
        var value = await CrashGuard.TryAsync(http, key, read);
        http.Items[key] = value;
        return value;
    }
}
