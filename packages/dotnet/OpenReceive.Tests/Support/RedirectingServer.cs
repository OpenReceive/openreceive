using System.Collections.Concurrent;
using System.Net;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging;

namespace OpenReceive.Tests.Support;

/// <summary>
/// A real HTTP server that answers every call with a redirect to its own <c>/elsewhere</c>.
/// An in-memory handler cannot stand in for it: following a redirect is the work of the
/// handler it would replace.
/// </summary>
public sealed class RedirectingServer(WebApplication app, ConcurrentQueue<string> asked) : IAsyncDisposable
{
    public string Url => app.Urls.Single();
    /// <summary>Method and path of each request, in order.</summary>
    public IReadOnlyList<string> Asked => asked.ToArray();

    /// <param name="elsewhere">What <c>/elsewhere</c> answers, for a client that followed: a 403 unless given.</param>
    public static async Task<RedirectingServer> StartAsync(HttpStatusCode status, (int Status, string ContentType, string Body)? elsewhere = null)
    {
        var other = elsewhere ?? (403, "application/json", """{"code":403,"msg":"a note from another service"}""");
        var asked = new ConcurrentQueue<string>();
        var builder = WebApplication.CreateSlimBuilder();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Logging.ClearProviders();
        var app = builder.Build();
        app.Run(async context =>
        {
            asked.Enqueue($"{context.Request.Method} {context.Request.Path}");
            if (context.Request.Path == "/elsewhere")
            {
                context.Response.StatusCode = other.Status;
                context.Response.ContentType = other.ContentType;
                await context.Response.WriteAsync(other.Body);
                return;
            }
            context.Response.StatusCode = (int)status;
            context.Response.Headers.Location = "/elsewhere";
        });
        await app.StartAsync();
        return new RedirectingServer(app, asked);
    }

    public async ValueTask DisposeAsync()
    {
        await app.StopAsync();
        await app.DisposeAsync();
    }
}
