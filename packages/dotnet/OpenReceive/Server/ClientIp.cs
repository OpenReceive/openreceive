using System.Globalization;
using System.Text.RegularExpressions;

namespace OpenReceive.Server;

/// <summary>
/// Client-IP bucketing shared by rate limiting and attempt-row stamping; ports the JS
/// clientIpBucket exactly. IPv4-mapped IPv6 collapses to the IPv4 in every spelling
/// (<c>::ffff:a.b.c.d</c>, <c>::ffff:cb00:7109</c>, the zero groups written out); IPv6 buckets to
/// its /64; IPv4 and already-bucketed values pass through; unparsable input passes through as-is.
/// </summary>
public static partial class ClientIp
{
    [GeneratedRegex(@"^\d{1,3}(\.\d{1,3}){3}$")]
    private static partial Regex DottedQuad();

    [GeneratedRegex("^[0-9a-f]{1,4}$")]
    private static partial Regex Hextet();

    /// <summary>No attributable IP stays null (the limiter fails open); anything else is normalized into the stored and counted bucket.</summary>
    public static string? Attributed(string? raw) => string.IsNullOrWhiteSpace(raw) ? null : Bucket(raw);

    public static string Bucket(string ip)
    {
        var value = ip.Trim().ToLowerInvariant();
        if (value.StartsWith("::ffff:", StringComparison.Ordinal) && value.Contains('.')) value = value["::ffff:".Length..];
        if (!value.Contains(':') || value.EndsWith("/64", StringComparison.Ordinal)) return value;
        var address = value.Split('%', 2)[0];
        var hextets = ExpandIpv6(address);
        if (hextets is null) return value;
        return MappedIpv4(hextets) ?? string.Join(':', hextets.Take(4)) + "::/64";
    }

    /// <summary>
    /// Whether the limiter may count this client value as one payer (the rate-limit-address
    /// vector): false for loopback, private, carrier-shared, link-local and unspecified
    /// addresses (and their IPv6 counterparts), true for every other IP and for any value that
    /// is not an IP at all.
    /// </summary>
    public static bool IsPayer(string value)
    {
        var address = value.Trim().ToLowerInvariant();
        if (address.StartsWith("::ffff:", StringComparison.Ordinal) && address.Contains('.')) address = address["::ffff:".Length..];
        if (!address.Contains(':')) return IsPayerIpv4(address);
        var withoutZone = address.Split('%', 2)[0];
        var hextets = ExpandIpv6(withoutZone.EndsWith("/64", StringComparison.Ordinal) ? withoutZone[..^3] : withoutZone);
        if (hextets is null) return true;
        if (MappedIpv4(hextets) is { } mapped) return IsPayerIpv4(mapped);
        // :: and ::1 (a /64 bucket of either is all zeros in its first four groups).
        if (hextets.Take(7).All(h => h == "0") && hextets[7] is "0" or "1") return false;
        var first = int.Parse(hextets[0], NumberStyles.HexNumber, CultureInfo.InvariantCulture);
        return !((first & 0xfe00) == 0xfc00 || (first & 0xffc0) == 0xfe80);
    }

    private static bool IsPayerIpv4(string address)
    {
        if (!DottedQuad().IsMatch(address)) return true;
        var octets = address.Split('.').Select(part => int.Parse(part, CultureInfo.InvariantCulture)).ToArray();
        if (octets.Max() > 255) return true;
        var (a, b) = (octets[0], octets[1]);
        return !(a == 0
            || a == 10
            || a == 127
            || (a == 100 && b >= 64 && b <= 127)
            || (a == 169 && b == 254)
            || (a == 172 && b >= 16 && b <= 31)
            || (a == 192 && b == 168));
    }

    /// <summary>
    /// The IPv4 address inside an IPv4-mapped IPv6 address (<c>::ffff:0:0/96</c>), from its eight
    /// groups. <c>::ffff:cb00:7109</c> and <c>0:0:0:0:0:ffff:203.0.113.9</c> are 203.0.113.9 too;
    /// read as IPv6 they would share the all-zero /64, which is never counted.
    /// </summary>
    private static string? MappedIpv4(List<string> hextets)
    {
        if (hextets.Count != 8 || hextets[5] != "ffff" || !hextets.Take(5).All(group => group == "0")) return null;
        var high = int.Parse(hextets[6], NumberStyles.HexNumber, CultureInfo.InvariantCulture);
        var low = int.Parse(hextets[7], NumberStyles.HexNumber, CultureInfo.InvariantCulture);
        return string.Create(CultureInfo.InvariantCulture, $"{high >> 8}.{high & 0xff}.{low >> 8}.{low & 0xff}");
    }

    private static List<string>? ExpandIpv6(string value)
    {
        if (value.Length == 0) return null;
        var parts = value.Split("::");
        if (parts.Length > 2) return null;
        var head = HextetsOf(parts[0]);
        var tail = parts.Length == 2 ? HextetsOf(parts[1]) : new List<string>();
        if (head is null || tail is null) return null;
        if (parts.Length == 1) return head.Count == 8 ? head : null;
        var missing = 8 - head.Count - tail.Count;
        if (missing < 1) return null;
        return head.Concat(Enumerable.Repeat("0", missing)).Concat(tail).ToList();
    }

    private static List<string>? HextetsOf(string segment)
    {
        var groups = new List<string>();
        if (segment.Length == 0) return groups;
        foreach (var group in segment.Split(':'))
        {
            if (Hextet().IsMatch(group))
            {
                var trimmed = group.TrimStart('0');
                groups.Add(trimmed.Length == 0 ? "0" : trimmed);
            }
            else if (DottedQuad().IsMatch(group))
            {
                var octets = group.Split('.').Select(part => int.Parse(part, CultureInfo.InvariantCulture)).ToArray();
                if (octets.Max() > 255) return null;
                // Embedded IPv4 tail expands to two hextets.
                groups.Add(((octets[0] << 8) | octets[1]).ToString("x", CultureInfo.InvariantCulture));
                groups.Add(((octets[2] << 8) | octets[3]).ToString("x", CultureInfo.InvariantCulture));
            }
            else
            {
                return null;
            }
        }
        return groups;
    }
}
