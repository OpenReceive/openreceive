using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Nop.Plugin.Payments.OpenReceive.Services;
using Nop.Web.Framework.Mvc.Routing;
using OpenReceive.AspNetCore;

namespace Nop.Plugin.Payments.OpenReceive.Infrastructure;

/// <summary>
/// The pay page (/openreceive-pay/{orderGuid}) and the engine's JSON route set under
/// /openreceive, mounted over the store's runtime engine. The engine decides 404 and 405
/// inside its prefix; until a wallet code is saved those routes answer the contract's opaque
/// 500 and the payment method stays hidden at checkout.
/// </summary>
public class RouteProvider : IRouteProvider
{
    public void RegisterRoutes(IEndpointRouteBuilder endpointRouteBuilder)
    {
        endpointRouteBuilder.MapControllerRoute(name: OpenReceiveDefaults.PayRouteName,
            pattern: OpenReceiveDefaults.PayPath + "/{orderGuid:guid}",
            defaults: new { controller = "OpenReceivePublic", action = "Pay" });

        endpointRouteBuilder.MapOpenReceive(OpenReceiveDefaults.ApiPrefix,
            context => context.RequestServices.GetRequiredService<StoreRuntime>().GetRouterAsync(context.RequestAborted));
    }

    public int Priority => 0;
}
