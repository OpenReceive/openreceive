#nullable enable
using System;
using System.Threading.Tasks;
using BTCPayServer.Plugins.OpenReceive.Nwc;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Filters;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace BTCPayServer.Plugins.OpenReceive;

/// <summary>
/// BTCPay disables a plugin, for every store on the server, and restarts when a web request
/// ends in an exception from it (<c>PluginExceptionHandler</c>). One unreadable invoice or
/// one moment without a database must not take payments away from every store, so nothing
/// this plugin runs inside a request lets an exception out: it is logged, and the page or
/// the call goes on without the part that failed.
/// </summary>
public static class CrashGuard
{
    /// <summary>
    /// Runs <paramref name="read"/> for one of BTCPay's own pages. On a failure the page
    /// renders without our part: null. A visitor who closed the page is not a failure.
    /// </summary>
    public static async Task<T?> TryAsync<T>(HttpContext http, string what, Func<Task<T?>> read) where T : class
    {
        try
        {
            return await read();
        }
        catch (Exception) when (http.RequestAborted.IsCancellationRequested)
        {
            return null;
        }
        catch (Exception e)
        {
            Log(http, what, e);
            return null;
        }
    }

    internal static void Log(HttpContext http, string what, Exception e) =>
        http.RequestServices.GetService<ILoggerFactory>()?.CreateLogger("BTCPayServer.Plugins.OpenReceive")
            .LogError("request.failed what={What} type={Type} error={Error} at={At}", what, e.GetType().Name, SecretSafeDiagnostics.Text(e.Message), SecretSafeDiagnostics.Text(e.StackTrace ?? string.Empty));
}

/// <summary>
/// The same rule for this plugin's own pages and routes: an exception no action handled is
/// a logged 503 the caller can retry, not the end of the plugin.
/// </summary>
[AttributeUsage(AttributeTargets.Class)]
public sealed class CrashGuardAttribute : ExceptionFilterAttribute
{
    public override void OnException(ExceptionContext context)
    {
        if (!context.HttpContext.RequestAborted.IsCancellationRequested)
        {
            CrashGuard.Log(context.HttpContext, context.ActionDescriptor.DisplayName ?? "request", context.Exception);
        }
        const string message = "OpenReceive could not complete this request. Retry shortly; the server log has the cause.";
        var browser = context.HttpContext.Request.Headers.Accept.ToString().Contains("text/html", StringComparison.OrdinalIgnoreCase);
        context.Result = new ContentResult
        {
            StatusCode = StatusCodes.Status503ServiceUnavailable,
            ContentType = browser ? "text/plain; charset=utf-8" : "application/json; charset=utf-8",
            Content = browser ? message : $$"""{"code":"temporarily_unavailable","message":"{{message}}"}""",
        };
        context.ExceptionHandled = true;
    }
}
