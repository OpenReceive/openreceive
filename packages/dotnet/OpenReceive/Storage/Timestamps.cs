using System.Globalization;

namespace OpenReceive.Storage;

/// <summary>
/// The payments table stores datetime columns (the Rails shape) in UTC; the engine computes
/// in unix seconds. Both directions live here so no column is ever read as local time.
/// </summary>
public static class Timestamps
{
    private const string Format = "yyyy-MM-dd HH:mm:ss";

    /// <summary>The UTC wall-clock instant as an unspecified-kind DateTime (what a timestamp-without-zone column holds).</summary>
    public static DateTime ToDateTime(long unixSeconds) =>
        DateTime.SpecifyKind(DateTimeOffset.FromUnixTimeSeconds(unixSeconds).UtcDateTime, DateTimeKind.Unspecified);

    /// <summary>The text form the PHP and Rails engines write to SQLite: <c>2026-01-02 03:04:05</c>.</summary>
    public static string ToText(long unixSeconds) =>
        DateTimeOffset.FromUnixTimeSeconds(unixSeconds).UtcDateTime.ToString(Format, CultureInfo.InvariantCulture);

    public static long FromDb(object? value, string column)
    {
        switch (value)
        {
            case null:
                throw new InvalidOperationException($"{column} is null");
            case DateTime dt:
                return new DateTimeOffset(DateTime.SpecifyKind(dt, DateTimeKind.Utc)).ToUnixTimeSeconds();
            case DateTimeOffset dto:
                return dto.ToUnixTimeSeconds();
            case long l:
                return l;
            case int i:
                return i;
            case decimal m:
                return (long)m;
            case string text:
                return FromText(text, column);
            default:
                return FromText(Convert.ToString(value, CultureInfo.InvariantCulture) ?? "", column);
        }
    }

    public static long? OptionalFromDb(object? value, string column) => value is null ? null : FromDb(value, column);

    private static long FromText(string raw, string column)
    {
        var text = raw.Trim();
        if (text.Length > 0 && text.All(char.IsAsciiDigit)) return long.Parse(text, CultureInfo.InvariantCulture);
        // Drivers hand back "2026-01-02 03:04:05", with an optional fraction and offset.
        var normalized = text.Replace('T', ' ');
        if (normalized.Length >= 19) normalized = normalized[..19];
        if (DateTime.TryParseExact(normalized, Format, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out var parsed))
        {
            return new DateTimeOffset(DateTime.SpecifyKind(parsed, DateTimeKind.Utc)).ToUnixTimeSeconds();
        }
        throw new InvalidOperationException($"{column} is not a datetime: {text}");
    }
}
