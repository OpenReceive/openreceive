using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace OpenReceive.Support;

/// <summary>
/// Integer coercion at the wire boundary (the PHP Support\Integers twin): integral JSON
/// numbers and integral digit strings are accepted, everything else is refused. Never a
/// silent float truncation.
/// </summary>
public static partial class Integers
{
    [GeneratedRegex(@"^\s*[+-]?\d+\s*$")]
    private static partial Regex IntegralText();

    public static long Parse(JsonNode? value, string label = "value")
    {
        if (value is JsonValue v)
        {
            switch (v.GetValueKind())
            {
                case JsonValueKind.Number:
                    if (Json.Long(v) is { } number) return number;
                    throw new ArgumentException($"{label} must be an integer.");
                case JsonValueKind.String:
                    return Parse(v.GetValue<string>(), label);
            }
        }
        throw new ArgumentException($"{label} must be an integer.");
    }

    public static long Parse(string? text, string label = "value")
    {
        if (text is null || !IntegralText().IsMatch(text)) throw new ArgumentException($"{label} must be an integer.");
        if (!long.TryParse(text.Trim(), NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out var parsed))
        {
            throw new ArgumentException($"{label} is out of range.");
        }
        return parsed;
    }

    public static long? Optional(JsonNode? value, string label = "value") => value is null ? null : Parse(value, label);
}
