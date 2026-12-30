using System.Globalization;
using System.Numerics;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using OpenReceive.Generated;

namespace OpenReceive;

/// <summary>
/// An exact non-negative decimal: <c>Units / 10^Scale</c>. Parsed from text, never from a
/// binary float, so fiat values and BTC prices keep every digit they were written with.
/// </summary>
public readonly record struct ExactDecimal(BigInteger Units, int Scale)
{
    public bool IsPositive => Units.Sign > 0;

    /// <summary>Plain decimal notation, trailing fraction zeros stripped (never exponent form).</summary>
    public override string ToString()
    {
        var units = Units;
        var scale = Scale;
        while (scale > 0 && units % 10 == 0)
        {
            units /= 10;
            scale--;
        }
        var digits = BigInteger.Abs(units).ToString(CultureInfo.InvariantCulture);
        if (scale > 0)
        {
            digits = digits.PadLeft(scale + 1, '0');
            digits = digits[..^scale] + "." + digits[^scale..];
        }
        else if (scale < 0)
        {
            digits += new string('0', -scale);
        }
        return units.Sign < 0 ? "-" + digits : digits;
    }
}

/// <summary>
/// Exact money math (the PHP Money\Money twin). Fiat values and BTC prices are decimal
/// STRINGS; msats are 64-bit integers. No binary float ever touches an amount:
/// <c>fiat-to-msats.usd</c> and <c>amount-boundaries</c> are the acceptance tests.
/// </summary>
public static partial class Money
{
    private const long SatsPerBtc = 100_000_000;

    /// <summary>The longest price a feed may send. A real price is a few dozen characters (the Go engine's maxDecimalLength).</summary>
    public const int MaxDecimalLength = 100;

    /// <summary>The largest power of ten a feed's JSON number may carry, either way: no price has more.</summary>
    public const int MaxJsonExponent = 40;

    [GeneratedRegex("^[0-9]+(?:\\.[0-9]+)?$")]
    private static partial Regex DecimalPattern();

    [GeneratedRegex("^-?(?<int>[0-9]+)(?:\\.(?<frac>[0-9]+))?(?:[eE](?<exp>[+-]?[0-9]+))?$")]
    private static partial Regex JsonNumberPattern();

    /// <summary>ceil((fiat × 1e8) / price) — the shared ceil-to-whole-sat rule.</summary>
    public static long QuoteFiatToSats(string fiatValue, string btcFiatPrice)
    {
        var fiat = Decimal(fiatValue, "fiat.value");
        var price = Decimal(btcFiatPrice, "btc_fiat_price");
        if (!price.IsPositive) throw new ArgumentException("btc_fiat_price must be greater than zero");
        // fiat = fu / 10^fs, price = pu / 10^ps → sats = ceil(fu · 10^ps · 1e8 / (pu · 10^fs)).
        var numerator = fiat.Units * BigInteger.Pow(10, price.Scale) * SatsPerBtc;
        var denominator = price.Units * BigInteger.Pow(10, fiat.Scale);
        var quotient = BigInteger.DivRem(numerator, denominator, out var remainder);
        if (!remainder.IsZero) quotient += 1;
        if (quotient > long.MaxValue) throw new ArgumentException("amount_msats is outside the safe range");
        return (long)quotient;
    }

    /// <summary>Bounded like every other amount path: a large fiat value at a low price must not pass 2^53-1.</summary>
    public static long QuoteFiatToMsats(string fiatValue, string btcFiatPrice)
    {
        var sats = QuoteFiatToSats(fiatValue, btcFiatPrice);
        if (sats > OpenReceiveTables.MaxAmountMsats / 1000) throw new ArgumentException("amount_msats is outside the safe range");
        return BoundedMsats(sats * 1000);
    }

    /// <summary>BTC / SAT / SATS amounts to msats; the amount must resolve to whole satoshis.</summary>
    public static long DirectToMsats(string currency, JsonNode? value) => DirectToMsats(currency, DecimalText(value, "amount.value"));

    public static long DirectToMsats(string currency, string value)
    {
        var amount = Decimal(value, "amount.value");
        var sats = currency switch
        {
            "BTC" => amount with { Units = amount.Units * SatsPerBtc },
            "SAT" or "SATS" => amount,
            _ => throw new ArgumentException("amount.currency must be BTC, SAT, or SATS"),
        };
        var divisor = BigInteger.Pow(10, sats.Scale);
        var whole = BigInteger.DivRem(sats.Units, divisor, out var remainder);
        if (!remainder.IsZero) throw new ArgumentException("amount must resolve to whole satoshis");
        if (whole > OpenReceiveTables.MaxAmountMsats / 1000) throw new ArgumentException("amount_msats is outside the safe range");
        return BoundedMsats((long)whole * 1000);
    }

    public static long BoundedMsats(long amount)
    {
        if (amount < OpenReceiveTables.MinAmountMsats || amount > OpenReceiveTables.MaxAmountMsats)
        {
            throw new ArgumentException("amount_msats is outside the safe range");
        }
        return amount;
    }

    /// <summary>A positive decimal string (digits with an optional fraction).</summary>
    public static ExactDecimal Decimal(string? text, string field)
    {
        if (text is null || !DecimalPattern().IsMatch(text)) throw new ArgumentException($"{field} must be a positive decimal string");
        var parsed = ParseUnsigned(text);
        if (!parsed.IsPositive) throw new ArgumentException($"{field} must be greater than zero");
        return parsed;
    }

    /// <summary>
    /// A JSON value that may carry an amount: a string, or an integral JSON number. A
    /// fractional JSON number has already lost the exactness the caller needed and is refused.
    /// </summary>
    public static string DecimalText(JsonNode? value, string field)
    {
        if (value is JsonValue v)
        {
            if (v.GetValueKind() == JsonValueKind.String) return v.GetValue<string>();
            if (v.GetValueKind() == JsonValueKind.Number && Support.Json.Long(v) is { } whole) return whole.ToString(CultureInfo.InvariantCulture);
        }
        throw new ArgumentException($"{field} must be a positive decimal string");
    }

    /// <summary>
    /// The exact value of a JSON number's text (which may carry an exponent), in plain
    /// decimal notation. Used for price feeds, whose JSON numbers are never read as doubles.
    /// </summary>
    public static ExactDecimal ParseJsonNumber(string text)
    {
        text = text.Trim();
        // The length and exponent limits stop 1e999999999 from asking for a gigabyte of
        // zeros, and ten megabytes of digits from minutes of arithmetic.
        var exponentAt = text.AsSpan().IndexOfAny('e', 'E');
        if ((exponentAt < 0 ? text.Length : exponentAt) > MaxDecimalLength) throw new ArgumentException("the number is too long");
        var match = JsonNumberPattern().Match(text);
        if (!match.Success) throw new ArgumentException($"not a JSON number: {text}");
        var frac = match.Groups["frac"].Success ? match.Groups["frac"].Value : "";
        var units = BigInteger.Parse(match.Groups["int"].Value + frac, CultureInfo.InvariantCulture);
        var scale = frac.Length;
        if (match.Groups["exp"].Success)
        {
            if (!int.TryParse(match.Groups["exp"].Value, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out var exponent) ||
                exponent < -MaxJsonExponent || exponent > MaxJsonExponent)
            {
                throw new ArgumentException("the exponent is too large");
            }
            scale -= exponent;
        }
        if (scale < 0)
        {
            units *= BigInteger.Pow(10, -scale);
            scale = 0;
        }
        if (text.TrimStart().StartsWith('-')) units = -units;
        return new ExactDecimal(units, scale);
    }

    private static ExactDecimal ParseUnsigned(string text)
    {
        var dot = text.IndexOf('.');
        if (dot < 0) return new ExactDecimal(BigInteger.Parse(text, CultureInfo.InvariantCulture), 0);
        var frac = text[(dot + 1)..];
        return new ExactDecimal(BigInteger.Parse(text[..dot] + frac, CultureInfo.InvariantCulture), frac.Length);
    }
}
