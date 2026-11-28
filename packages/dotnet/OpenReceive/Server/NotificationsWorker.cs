using System.Globalization;
using Microsoft.Extensions.Logging;
using OpenReceive.Support;

namespace OpenReceive.Server;

/// <summary>
/// The OPTIONAL long-lived worker: listens for NWC-02 <c>payment_received</c> notifications AND
/// runs the periodic reconcile pass in the same process — the safety net for notifications
/// missed while it was down. The web process never does this; its default is request-path
/// opportunistic reconcile. Every pass claims the same durable gate, so running both never
/// double-scans. Resubscribes with the shared backoff ramp when the subscription ends.
/// </summary>
public sealed class NotificationsWorker
{
    public const string ReconcileIntervalEnv = "OPENRECEIVE_NOTIFICATIONS_RECONCILE_INTERVAL_SECONDS";
    public const int DefaultReconcileIntervalSeconds = 15;

    private readonly Service _service;
    private readonly Reconciler _reconciler;
    private readonly int _intervalSeconds;
    private readonly ILogger? _logger;
    private readonly Func<TimeSpan, CancellationToken, Task> _delay;

    public NotificationsWorker(Service service, Reconciler reconciler, int reconcileIntervalSeconds = DefaultReconcileIntervalSeconds, ILogger? logger = null, Func<TimeSpan, CancellationToken, Task>? delay = null)
    {
        _service = service;
        _reconciler = reconciler;
        _intervalSeconds = Math.Max(1, reconcileIntervalSeconds);
        _logger = logger;
        _delay = delay ?? Task.Delay;
    }

    public static int IntervalFromEnvironment(IReadOnlyDictionary<string, string?> env)
    {
        var raw = env.GetValueOrDefault(ReconcileIntervalEnv)?.Trim() ?? "";
        return raw.Length == 0 || !int.TryParse(raw, NumberStyles.Integer, CultureInfo.InvariantCulture, out var seconds)
            ? DefaultReconcileIntervalSeconds
            : Math.Max(1, seconds);
    }

    /// <summary>One periodic pass, outside the subscription (a cron-style run).</summary>
    public async Task PeriodicPassAsync(CancellationToken cancellationToken)
    {
        try
        {
            await _reconciler.ReconcileAsync(60, null, cancellationToken).ConfigureAwait(false);
        }
        catch (Exception e) when (e is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
        {
            _logger?.LogWarning("openreceive notifications periodic reconcile failed (will retry): {Error}", Reconciler.SanitizeFailureMessage(e));
        }
    }

    /// <summary>
    /// Run until <paramref name="stoppingToken"/> is cancelled: the periodic pass on its own
    /// timer, and the subscription resubscribed after each end with the backoff ramp.
    /// </summary>
    public async Task RunAsync(CancellationToken stoppingToken)
    {
        if (stoppingToken.IsCancellationRequested) return;
        var periodic = RunPeriodicAsync(stoppingToken);
        int? backoff = null;
        try
        {
            while (!stoppingToken.IsCancellationRequested)
            {
                var subscribedAt = Clocks.Monotonic();
                Exception? failure = null;
                try
                {
                    await _service.SubscribeNotificationsAsync(n => _reconciler.HandleNotificationAsync(n, stoppingToken), stoppingToken).ConfigureAwait(false);
                }
                catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
                {
                    break;
                }
                catch (Exception e)
                {
                    failure = e;
                }
                if (stoppingToken.IsCancellationRequested) break;
                backoff = Reconciler.NotificationsRetryDelay(backoff, Clocks.Monotonic() - subscribedAt);
                if (failure is null)
                {
                    _logger?.LogWarning("openreceive notifications subscription ended; retrying in {Backoff}s", backoff);
                }
                else
                {
                    _logger?.LogWarning("openreceive notifications error: {Error}; retrying in {Backoff}s (the periodic reconcile pass still covers settlements)", Reconciler.SanitizeFailureMessage(failure), backoff);
                }
                try
                {
                    await _delay(TimeSpan.FromSeconds(backoff.Value), stoppingToken).ConfigureAwait(false);
                }
                catch (OperationCanceledException)
                {
                    break;
                }
            }
        }
        finally
        {
            try
            {
                await periodic.ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
            }
        }
    }

    private async Task RunPeriodicAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            await PeriodicPassAsync(stoppingToken).ConfigureAwait(false);
            try
            {
                await _delay(TimeSpan.FromSeconds(_intervalSeconds), stoppingToken).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                return;
            }
        }
    }
}
