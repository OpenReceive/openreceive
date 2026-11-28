using Microsoft.AspNetCore.Antiforgery;
using Microsoft.AspNetCore.Mvc;
using Nop.Core;
using Nop.Core.Domain.Payments;
using Nop.Core.Http;
using Nop.Plugin.Payments.OpenReceive.Models;
using Nop.Plugin.Payments.OpenReceive.Services;
using Nop.Services.Orders;
using Nop.Web.Framework.Controllers;

namespace Nop.Plugin.Payments.OpenReceive.Controllers;

/// <summary>
/// The persistent pay page, /openreceive-pay/{orderGuid}: nopCommerce redirects here after
/// the order is placed (and from the order's "Complete payment" button). The order's GUID
/// is the key, as in nopCommerce's own guest order links; opening the page lets this
/// browser pay that order (<see cref="PaymentGrants"/>). The page shows the checkout while
/// the order awaits payment and a paid notice once it is paid, so a customer can come back
/// to it later, for instance for a swap refund.
/// </summary>
public class OpenReceivePublicController(
    IOrderService orderService,
    IStoreOrders storeOrders,
    PaymentGrants grants,
    StoreRuntime runtime,
    IAntiforgery antiforgery,
    IWorkContext workContext) : BasePluginController
{
    public async Task<IActionResult> Pay(Guid orderGuid)
    {
        var order = await orderService.GetOrderByGuidAsync(orderGuid);
        if (!OrderRules.IsOurs(order)) return NotFound();
        grants.Grant(HttpContext, order.Id);
        if (order.PaymentStatus == PaymentStatus.Pending)
        {
            try
            {
                // A payment that settled while its completion failed is finished here too.
                if (await runtime.RepairOrderAsync(storeOrders, order.Id, HttpContext.RequestAborted) > 0)
                {
                    order = await orderService.GetOrderByIdAsync(order.Id);
                }
            }
            catch (Exception e) when (e is not OperationCanceledException)
            {
                await storeOrders.WarningAsync($"OpenReceive: the pay page could not check order {OrderRules.DisplayNumber(order)}'s payment record.", e);
            }
        }
        var customer = await workContext.GetCurrentCustomerAsync();
        var pathBase = Request.PathBase.Value ?? "";
        Response.Headers.CacheControl = "no-store";
        var model = new PayModel
        {
            OrderId = order.Id,
            OrderNumber = OrderRules.DisplayNumber(order),
            Paid = order.PaymentStatus == PaymentStatus.Paid,
            Payable = OrderRules.IsPayable(order),
            ApiPrefix = pathBase + OpenReceiveDefaults.ApiPrefix,
            ContentPath = pathBase + OpenReceiveDefaults.ContentPath,
            AntiforgeryToken = antiforgery.GetAndStoreTokens(HttpContext).RequestToken ?? "",
            AntiforgeryHeader = OpenReceiveDefaults.AntiforgeryHeader,
            OrderDetailsUrl = customer?.Id == order.CustomerId ? Url.RouteUrl(NopRouteNames.Standard.ORDER_DETAILS, new { orderId = order.Id }) : null,
            AssetVersion = typeof(OpenReceivePublicController).Assembly.GetName().Version?.ToString() ?? "",
        };
        return View("~/Plugins/Payments.OpenReceive/Views/Pay.cshtml", model);
    }
}
