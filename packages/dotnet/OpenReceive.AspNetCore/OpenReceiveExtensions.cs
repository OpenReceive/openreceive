using System.Text;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Http;
using Microsoft.Extensions.Logging;
using OpenReceive.Server;
using OpenReceive.Support;

namespace OpenReceive.AspNetCore;

public static class OpenReceiveServiceCollectionExtensions
{
    /// <summary>
    /// Registers the OpenReceive engine with <typeparamref name="THost"/> as the host contract
    /// (scoped: it may take a DbContext). Configure the database handle in
    /// <paramref name="configure"/>; NWC_URI and LSC_URI_* come from IConfiguration.
    /// </summary>
    public static IServiceCollection AddOpenReceive<THost>(this IServiceCollection services, Action<OpenReceiveOptions> configure)
        where THost : class, IOpenReceiveHost
    {
        services.TryAddScoped<THost>();
        services.AddOptions<OpenReceiveOptions>().Configure(configure);
        services.AddSingleton(new OpenReceiveHostType(typeof(THost)));
        services.TryAddSingleton<OpenReceiveRuntime>();
        // Where the app has IHttpClientFactory, the engine's client comes from it. After the app's
        // own configuration, so its handler (a proxy, say) is kept and only told not to follow.
        services.PostConfigure<HttpClientFactoryOptions>(OpenReceiveRuntime.HttpClientName, static options =>
            options.HttpMessageHandlerBuilderActions.Add(static builder => RefuseRedirects(builder.PrimaryHandler)));
        services.AddHostedService<OpenReceiveStartupGate>();
        services.AddHostedService<OpenReceiveWorkerGate>();
        return services;
    }

    /// <summary>The swap provider's key and signature must not follow a redirect.</summary>
    private static void RefuseRedirects(HttpMessageHandler handler)
    {
        if (handler is SocketsHttpHandler { AllowAutoRedirect: true } sockets) sockets.AllowAutoRedirect = false;
        else if (handler is HttpClientHandler { AllowAutoRedirect: true } client) client.AllowAutoRedirect = false;
    }

    /// <summary>Runs <see cref="OpenReceiveStartup"/> only when EagerStart is on.</summary>
    private sealed class OpenReceiveStartupGate(OpenReceiveRuntime runtime) : IHostedService
    {
        public Task StartAsync(CancellationToken cancellationToken) =>
            runtime.Options.EagerStart ? new OpenReceiveStartup(runtime).StartAsync(cancellationToken) : Task.CompletedTask;

        public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;
    }

    /// <summary>Runs the notifications worker only when RunNotificationsWorker is on.</summary>
    private sealed class OpenReceiveWorkerGate(OpenReceiveRuntime runtime, ILoggerFactory? loggers = null) : BackgroundService
    {
        protected override async Task ExecuteAsync(CancellationToken stoppingToken)
        {
            if (!runtime.Options.RunNotificationsWorker) return;
            var logger = loggers?.CreateLogger("OpenReceive");
            try
            {
                var engine = await EngineAsync(logger, stoppingToken).ConfigureAwait(false);
                await engine.NotificationsWorker(runtime.Environment()).RunAsync(stoppingToken).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
            }
            catch (Exception e)
            {
                logger?.LogError("[openreceive] the notifications worker stopped: {Error}", Reconciler.SanitizeFailureMessage(e));
            }
        }

        /// <summary>
        /// The engine, waited for. With EagerStart off nothing has checked the wallet when this
        /// starts, and a wallet that cannot be reached at that moment must not leave the worker
        /// off until the next restart. It asks again after a wait that doubles from one second up
        /// to a minute, as the routes do; a call inside the runtime's own wait gets the remembered
        /// refusal and asks the wallet nothing.
        /// </summary>
        private async Task<Engine> EngineAsync(ILogger? logger, CancellationToken stoppingToken)
        {
            var wait = 0d;
            while (true)
            {
                try
                {
                    return await runtime.GetEngineAsync(stoppingToken).ConfigureAwait(false);
                }
                catch (Exception e) when (!stoppingToken.IsCancellationRequested && e is not ObjectDisposedException)
                {
                    if (wait == 0)
                    {
                        logger?.LogWarning("[openreceive] the notifications worker is waiting for the engine and tries again until it starts: {Error}", Reconciler.SanitizeFailureMessage(e));
                    }
                    wait = Math.Min(Math.Max(2 * wait, OpenReceiveRuntime.WalletRetryFirstSeconds), OpenReceiveRuntime.WalletRetryMaxSeconds);
                    await runtime.WorkerRetryDelay(TimeSpan.FromSeconds(wait), stoppingToken).ConfigureAwait(false);
                }
            }
        }
    }
}

public static class OpenReceiveEndpointRouteBuilderExtensions
{
    /// <summary>
    /// Mounts exactly the route set in spec/openapi/openreceive-http.v1.yaml under
    /// <paramref name="prefix"/>: POST checkouts/prepare, checkouts, payments/check, swaps/quote,
    /// swaps, swaps/status, swaps/refunds and GET rates. 404 and 405 are decided inside the
    /// prefix, bodies are capped at 64 KiB and must be application/json, and a
    /// <c>Sec-Fetch-Site: cross-site</c> request is refused. Every payment route first runs one
    /// gated reconcile pass. Returns the builder so the host can add its own conventions.
    /// </summary>
    public static IEndpointConventionBuilder MapOpenReceive(this IEndpointRouteBuilder endpoints, string? prefix = null)
    {
        var runtime = endpoints.ServiceProvider.GetRequiredService<OpenReceiveRuntime>();
        var mount = "/" + (prefix ?? runtime.Options.Prefix).Trim('/');
        OpenReceiveRouter? router = null;
        var routerGate = new SemaphoreSlim(1, 1);
        return MapRoutes(endpoints, mount, async context =>
        {
            if (router is not null) return router;
            await routerGate.WaitAsync(context.RequestAborted).ConfigureAwait(false);
            try
            {
                return router ??= (await runtime.GetEngineAsync(context.RequestAborted).ConfigureAwait(false)).CreateRouter(mount);
            }
            finally
            {
                routerGate.Release();
            }
        });
    }

    /// <summary>
    /// Mounts a router the host composed itself (the advanced hook surface over a
    /// <see cref="RequestHandler"/>, or <see cref="Engine.CreateRouter"/>) at its own prefix.
    /// </summary>
    public static IEndpointConventionBuilder MapOpenReceive(this IEndpointRouteBuilder endpoints, OpenReceiveRouter router) =>
        MapRoutes(endpoints, "/" + router.Prefix.Trim('/'), _ => Task.FromResult(router));

    /// <summary>
    /// Mounts the route set at <paramref name="prefix"/> over a router the host resolves on each
    /// request: for a host that rebuilds its engine at runtime, such as a store plugin whose
    /// wallet code is saved from its admin page. The router must be mounted at the same
    /// prefix. A throw while resolving it answers the contract's opaque 500.
    /// </summary>
    public static IEndpointConventionBuilder MapOpenReceive(this IEndpointRouteBuilder endpoints, string prefix, Func<HttpContext, Task<OpenReceiveRouter>> routerFor) =>
        MapRoutes(endpoints, "/" + prefix.Trim('/'), routerFor);

    private static IEndpointConventionBuilder MapRoutes(IEndpointRouteBuilder endpoints, string mount, Func<HttpContext, Task<OpenReceiveRouter>> routerFor)
    {
        async Task Handle(HttpContext context)
        {
            OpenReceiveHttpResponse response;
            try
            {
                var router = await routerFor(context).ConfigureAwait(false);
                response = await router.HandleAsync(new OpenReceiveHttpRequest
                {
                    Method = context.Request.Method,
                    Path = context.Request.Path.Value ?? "",
                    QueryString = context.Request.QueryString.Value?.TrimStart('?') ?? "",
                    Header = name => context.Request.Headers.TryGetValue(name, out var values) && values.Count > 0 ? values.ToString() : null,
                    Body = context.Request.Body,
                    ContentLength = context.Request.ContentLength,
                    HostRequest = context,
                }, context.RequestAborted).ConfigureAwait(false);
            }
            catch (Exception e) when (!context.RequestAborted.IsCancellationRequested)
            {
                // The engine could not be built (wallet preflight, configuration): the opaque contract 500.
                var logger = context.RequestServices.GetService<ILoggerFactory>()?.CreateLogger("OpenReceive");
                logger?.LogError("[openreceive] the engine is not available: {Error}", Reconciler.SanitizeFailureMessage(e));
                var requestId = OpenReceiveRouter.NewRequestId();
                response = new OpenReceiveHttpResponse(500,
                    new Dictionary<string, string> { ["content-type"] = "application/json; charset=utf-8", ["x-request-id"] = requestId },
                    new System.Text.Json.Nodes.JsonObject { ["code"] = "INTERNAL", ["message"] = "Internal server error.", ["request_id"] = requestId });
            }
            context.Response.StatusCode = response.Status;
            foreach (var (name, value) in response.Headers)
            {
                if (name.Equals("content-type", StringComparison.OrdinalIgnoreCase)) context.Response.ContentType = value;
                else context.Response.Headers[name] = value;
            }
            var bytes = Encoding.UTF8.GetBytes(Json.Encode(response.Body));
            context.Response.ContentLength = bytes.Length;
            await context.Response.Body.WriteAsync(bytes, context.RequestAborted).ConfigureAwait(false);
        }

        // The doctor reports the real mount, not options.Prefix.
        endpoints.ServiceProvider.GetService<OpenReceiveRuntime>()?.RecordMount(mount);
        var group = endpoints.MapGroup(mount);
        group.Map("/", (RequestDelegate)Handle);
        group.Map("/{**path}", (RequestDelegate)Handle);
        return group;
    }
}
