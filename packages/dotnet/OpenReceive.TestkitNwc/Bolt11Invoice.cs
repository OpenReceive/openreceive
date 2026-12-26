using System.Security.Cryptography;
using System.Text;
using NBitcoin.Secp256k1;
using SHA256 = System.Security.Cryptography.SHA256;

namespace OpenReceive.TestkitNwc;

/// <summary>
/// A real, signed BOLT11 string for the in-memory wallet: every reader accepts it, and nobody
/// can pay it, because the node key behind it is made up here and has no channel. BTCPay's
/// checkout reads the invoice it shows, so a placeholder there is an error page.
/// </summary>
public static class Bolt11Invoice
{
    private const string Charset = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

    public static string Encode(string network, long amountMsats, string paymentHash, string? description,
        string? descriptionHash, long createdAt, long expirySeconds, ECPrivKey nodeKey)
    {
        // 1 msat = 10 pico-BTC; "p" is the BOLT11 pico multiplier.
        var hrp = Prefix(network) + amountMsats * 10 + "p";
        var words = new List<byte>();
        Number(words, createdAt, 7);
        Bytes(words, 'p', Convert.FromHexString(paymentHash));
        Bytes(words, 's', SHA256.HashData(Encoding.ASCII.GetBytes(paymentHash))); // payment secret
        if (descriptionHash is not null) Bytes(words, 'h', Convert.FromHexString(descriptionHash));
        else Bytes(words, 'd', Truncated(description ?? string.Empty));
        Field(words, 'x', Minimal(expirySeconds));
        Field(words, 'c', Minimal(18));
        Field(words, '9', [16, 8, 0]); // var_onion_optin and payment_secret, both required

        var signed = Encoding.ASCII.GetBytes(hrp).Concat(ToBytes(words)).ToArray();
        if (!nodeKey.TrySignRecoverable(SHA256.HashData(signed), out var signature))
            throw new InvalidOperationException("the invoice could not be signed");
        var compact = new byte[65];
        signature.WriteToSpanCompact(compact.AsSpan(0, 64), out var recovery);
        compact[64] = (byte)recovery;
        words.AddRange(ToWords(compact));

        var text = new StringBuilder(hrp).Append('1');
        foreach (var word in words.Concat(Checksum(hrp, words))) text.Append(Charset[word]);
        return text.ToString();
    }

    private static string Prefix(string network) => network switch
    {
        "mainnet" => "lnbc",
        "testnet" => "lntb",
        "signet" => "lntbs",
        _ => "lnbcrt",
    };

    /// <summary>The field's length is 10 bits of 5-bit words, so 639 bytes at most.</summary>
    private static byte[] Truncated(string text)
    {
        while (Encoding.UTF8.GetByteCount(text) > 639) text = text[..^1];
        return Encoding.UTF8.GetBytes(text);
    }

    private static void Bytes(List<byte> words, char type, byte[] value) => Field(words, type, ToWords(value));

    private static void Field(List<byte> words, char type, byte[] value)
    {
        words.Add((byte)Charset.IndexOf(type));
        Number(words, value.Length, 2);
        words.AddRange(value);
    }

    private static void Number(List<byte> words, long value, int length)
    {
        for (var i = length - 1; i >= 0; i--) words.Add((byte)((value >> (5 * i)) & 31));
    }

    private static byte[] Minimal(long value)
    {
        var length = 1;
        while (value >> (5 * length) != 0) length++;
        var words = new List<byte>();
        Number(words, value, length);
        return words.ToArray();
    }

    private static byte[] ToWords(byte[] bytes) => Regroup(bytes, 8, 5);

    /// <summary>What BOLT11 signs: the words as bytes, the last one padded with zero bits.</summary>
    private static byte[] ToBytes(List<byte> words) => Regroup(words, 5, 8);

    private static byte[] Regroup(IEnumerable<byte> values, int from, int to)
    {
        var result = new List<byte>();
        int buffer = 0, bits = 0;
        foreach (var value in values)
        {
            buffer = ((buffer << from) | value) & 0xFFFF;
            bits += from;
            while (bits >= to)
            {
                bits -= to;
                result.Add((byte)((buffer >> bits) & ((1 << to) - 1)));
            }
        }
        if (bits > 0) result.Add((byte)((buffer << (to - bits)) & ((1 << to) - 1)));
        return result.ToArray();
    }

    private static byte[] Checksum(string hrp, List<byte> words)
    {
        uint[] generator = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
        var check = 1u;
        void Feed(int value)
        {
            var top = check >> 25;
            check = ((check & 0x1ffffff) << 5) ^ (uint)value;
            for (var i = 0; i < 5; i++) if (((top >> i) & 1) == 1) check ^= generator[i];
        }
        foreach (var c in hrp) Feed(c >> 5);
        Feed(0);
        foreach (var c in hrp) Feed(c & 31);
        foreach (var word in words) Feed(word);
        for (var i = 0; i < 6; i++) Feed(0);
        check ^= 1;
        return Enumerable.Range(0, 6).Select(i => (byte)((check >> (5 * (5 - i))) & 31)).ToArray();
    }
}
