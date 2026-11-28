using Microsoft.Extensions.Logging;
using OpenReceive.Storage;
using OpenReceive.Support;

namespace OpenReceive.Server;

/// <summary>Settings for the built-in per-IP limiter.</summary>
public sealed record RateLimitingOptions(int LimitPerHour = RateLimit.DefaultLimitPerHour, int? LimitPerDay = null);

/// <summary>
/// The built-in per-IP invoice rate limiter: a COUNT over the engine-owned rows' client_ip
/// within the rolling window (inserted_at, per the rate-limit-window vector), throttling only
/// the minting actions. OFF by default — shared-IP deployments (POS terminals, kiosks) must
/// never be throttled by accident. An address that cannot be a payer (the host's own proxy or
/// network) is never counted.
/// </summary>
public static class RateLimit
{
    public const int DefaultLimitPerHour = 60;
    public const int HourSeconds = 3_600;
    public const int DaySeconds = 86_400;
    public const string BuiltInMessage = "Too many payment attempts. Please try again later.";
    public const int RefusalWarningSeconds = 60;

    public static Func<AuthorizeContext, CancellationToken, Task<bool>> BuiltIn(
        IPaymentRepository repository,
        Func<object?, string?> clientIp,
        RateLimitingOptions? options = null,
        ILogger? logger = null,
        Func<long>? clock = null)
    {
        options ??= new RateLimitingOptions();
        if (options.LimitPerHour <= 0) throw new ConfigurationException($"OpenReceive rateLimiting LimitPerHour must be a positive integer (got {options.LimitPerHour}).");
        if (options.LimitPerDay is <= 0) throw new ConfigurationException($"OpenReceive rateLimiting LimitPerDay must be a positive integer (got {options.LimitPerDay}).");
        clock ??= Clocks.System;
        var warned = 0;
        var warnedNotAPayer = 0;
        long lastRefusalWarning = long.MinValue;
        var gate = new object();

        RateLimitedException Refuse(string ip, long counted, int limit, string window, long at)
        {
            lock (gate)
            {
                if (lastRefusalWarning == long.MinValue || at - lastRefusalWarning >= RefusalWarningSeconds)
                {
                    lastRefusalWarning = at;
                    logger?.LogWarning(
                        "[openreceive] rateLimiting refused a new payment from {Ip}: {Counted} made in the last {Window}, limit {Limit}. "
                        + "If {Ip2} is your proxy, load balancer or CDN rather than one payer, every payer is sharing this limit: "
                        + "pass the payer's own address — see https://openreceive.org/guides/rate-limiting.md",
                        ip, counted, window, limit, ip);
                }
            }
            return new RateLimitedException(BuiltInMessage);
        }

        return async (context, cancellationToken) =>
        {
            if (context.Action is not ("checkout.create" or "swap.create")) return true;
            var ip = clientIp(context.Request) ?? "";
            if (ip.Length == 0)
            {
                if (Interlocked.Exchange(ref warned, 1) == 0)
                {
                    logger?.LogWarning("[openreceive] rate limiting is enabled but no client IP could be resolved; attempts from this request are not counted. Configure ClientIp. https://openreceive.org/guides/rate-limiting.md");
                }
                return true;
            }
            if (!ClientIp.IsPayer(ip))
            {
                if (Interlocked.Exchange(ref warnedNotAPayer, 1) == 0)
                {
                    logger?.LogWarning(
                        "[openreceive] rateLimiting is on, but this request's client address is {Ip}, a private or loopback address: "
                        + "your own proxy or network, not the payer. Limiting it would make every payer share one limit, so the request "
                        + "was allowed and such requests are not limited. Pass the payer's own address (ForwardedHeaders) — see "
                        + "https://openreceive.org/guides/rate-limiting.md", ip);
                }
                return true;
            }
            var now = clock();
            var lastHour = await repository.CountAttemptsFromIpAsync(ip, now - HourSeconds, cancellationToken).ConfigureAwait(false);
            if (lastHour >= options.LimitPerHour) throw Refuse(ip, lastHour, options.LimitPerHour, "hour", now);
            if (options.LimitPerDay is { } perDay)
            {
                var lastDay = await repository.CountAttemptsFromIpAsync(ip, now - DaySeconds, cancellationToken).ConfigureAwait(false);
                if (lastDay >= perDay) throw Refuse(ip, lastDay, perDay, "24 hours", now);
            }
            return true;
        };
    }
}
