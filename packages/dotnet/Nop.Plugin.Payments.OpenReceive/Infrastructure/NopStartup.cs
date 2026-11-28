using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Antiforgery;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Nop.Core.Infrastructure;
using Nop.Plugin.Payments.OpenReceive.Services;
using OpenReceive.Server;

namespace Nop.Plugin.Payments.OpenReceive.Infrastructure;

/// <summary>Registers the plugin's services and puts nopCommerce's antiforgery in front of the JSON routes.</summary>
public class NopStartup : INopStartup
{
    public void ConfigureServices(IServiceCollection services, IConfiguration configuration)
    {
        services.AddSingleton<StoreRuntime>();
        services.AddSingleton<PaymentGrants>();
        services.AddScoped<IStoreOrders, NopStoreOrders>();
    }

    /// <summary>
    /// nopCommerce's antiforgery is an MVC filter, so it never sees the engine's endpoint
    /// routes. The engine already refuses a cross-site browser request (Sec-Fetch-Site) and
    /// anything but application/json, which no plain HTML form can send; this adds the
    /// store's own token as well: the pay page renders it in a csrf-token meta tag, the
    /// checkout sends it back in the RequestVerificationToken header on every POST, and a
    /// POST under /openreceive without a valid one is refused here with the engine's error
    /// shape. GET /rates is public, as in the route contract.
    /// </summary>
    public void Configure(IApplicationBuilder application)
    {
        application.Use(async (context, next) =>
        {
            if (HttpMethods.IsPost(context.Request.Method) && context.Request.Path.StartsWithSegments(OpenReceiveDefaults.ApiPrefix))
            {
                var antiforgery = context.RequestServices.GetRequiredService<IAntiforgery>();
                if (!await antiforgery.IsRequestValidAsync(context))
                {
                    await RefuseAsync(context);
                    return;
                }
            }
            await next(context);
        });
    }

    private static async Task RefuseAsync(HttpContext context)
    {
        var requestId = OpenReceiveRouter.NewRequestId();
        var body = new JsonObject
        {
            ["code"] = "FORBIDDEN",
            ["message"] = "This page has expired. Reload it and try again.",
            ["request_id"] = requestId,
        }.ToJsonString();
        context.Response.StatusCode = StatusCodes.Status403Forbidden;
        context.Response.ContentType = "application/json; charset=utf-8";
        context.Response.Headers["x-request-id"] = requestId;
        context.Response.Headers.CacheControl = "no-store";
        await context.Response.WriteAsync(body);
    }

    /// <summary>After nopCommerce's authentication (500), so a signed-in customer's token validates, and before its endpoints (900).</summary>
    public int Order => 550;
}
