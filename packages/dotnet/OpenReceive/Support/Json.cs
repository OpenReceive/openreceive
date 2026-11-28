using System.Globalization;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace OpenReceive.Support;

/// <summary>
/// Small helpers over System.Text.Json.Nodes, the shape every OpenReceive record takes in
/// this engine (checkout snapshots, swap data, wallet details, HTTP bodies). They mirror
/// the PHP engine's Records helpers: wire payloads are JSON objects with snake_case keys.
/// </summary>
public static class Json
{
    /// <summary>Compact JSON with slashes and non-ASCII left as they are (the PHP engine's JSON_UNESCAPED_*).</summary>
    public static readonly JsonSerializerOptions Compact = new()
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        WriteIndented = false,
    };

    public static string Encode(JsonNode? node) => node is null ? "null" : node.ToJsonString(Compact);

    public static JsonNode? Parse(string text) => JsonNode.Parse(text);

    /// <summary>The value as an object, or null when it is not one.</summary>
    public static JsonObject? AsObject(JsonNode? node) => node as JsonObject;

    /// <summary>A deep copy of the object, or an empty object for a non-object.</summary>
    public static JsonObject ObjectOrEmpty(JsonNode? node) => node is JsonObject o ? (JsonObject)o.DeepClone() : new JsonObject();

    public static JsonObject Clone(JsonObject value) => (JsonObject)value.DeepClone();

    public static JsonNode? Clone(JsonNode? value) => value?.DeepClone();

    public static string? String(JsonNode? node) =>
        node is JsonValue v && v.GetValueKind() == JsonValueKind.String ? v.GetValue<string>() : null;

    /// <summary>A scalar as text (string, number or boolean), the way PHP's (string) cast reads it; null otherwise.</summary>
    public static string? ScalarText(JsonNode? node)
    {
        if (node is not JsonValue v) return null;
        return v.GetValueKind() switch
        {
            JsonValueKind.String => v.GetValue<string>(),
            JsonValueKind.Number => v.ToJsonString(),
            JsonValueKind.True => "1",
            JsonValueKind.False => "",
            _ => null,
        };
    }

    public static bool? Bool(JsonNode? node) => node is JsonValue v && v.GetValueKind() is JsonValueKind.True or JsonValueKind.False ? v.GetValue<bool>() : null;

    public static bool IsTrue(JsonNode? node) => Bool(node) == true;

    /// <summary>An integral JSON number as a long, or null.</summary>
    public static long? Long(JsonNode? node)
    {
        if (node is not JsonValue v || v.GetValueKind() != JsonValueKind.Number) return null;
        if (v.TryGetValue<long>(out var l)) return l;
        if (v.TryGetValue<int>(out var i)) return i;
        if (v.TryGetValue<decimal>(out var m) && decimal.Truncate(m) == m && m >= long.MinValue && m <= long.MaxValue) return (long)m;
        return null;
    }

    public static bool Has(JsonObject record, string key) => record.TryGetPropertyValue(key, out var value) && value is not null;

    /// <summary>A copy without the null-valued members (the Ruby <c>compact</c>).</summary>
    public static JsonObject Compacted(JsonObject record)
    {
        var copy = new JsonObject();
        foreach (var (key, value) in record)
        {
            if (value is not null) copy[key] = value.DeepClone();
        }
        return copy;
    }

    /// <summary>Builds an object from pairs, dropping the null ones.</summary>
    public static JsonObject CompactObject(params (string Key, JsonNode? Value)[] pairs)
    {
        var o = new JsonObject();
        foreach (var (key, value) in pairs)
        {
            if (value is not null) o[key] = value;
        }
        return o;
    }

    public static JsonArray Array(IEnumerable<JsonNode?> items) => new(items.ToArray());

    public static JsonArray Strings(IEnumerable<string> items) => new(items.Select(s => (JsonNode?)JsonValue.Create(s)).ToArray());

    /// <summary>Deep equality over JSON text with object keys sorted, used where PHP compares arrays with ==.</summary>
    public static bool DeepEquals(JsonNode? a, JsonNode? b) => JsonNode.DeepEquals(a, b);

    public static string Invariant(long value) => value.ToString(CultureInfo.InvariantCulture);
}
