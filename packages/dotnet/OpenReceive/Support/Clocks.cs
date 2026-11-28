using System.Diagnostics;

namespace OpenReceive.Support;

/// <summary>Wall-clock unix seconds (overridable by every engine component) and a monotonic clock for deadlines.</summary>
public static class Clocks
{
    public static readonly Func<long> System = static () => DateTimeOffset.UtcNow.ToUnixTimeSeconds();

    /// <summary>Monotonic seconds; deadlines are compared against this, never against wall time.</summary>
    public static double Monotonic() => Stopwatch.GetTimestamp() / (double)Stopwatch.Frequency;
}
