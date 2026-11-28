using System.Security.Cryptography;
using System.Text;
using OpenReceive.Nwc;
using OpenReceive.Server;
using OpenReceive.Swaps;
using OpenReceive.Wallet;

namespace Nop.Plugin.Payments.OpenReceive.Services;

/// <summary>The decrypted codes, in memory only. Its string form never shows them.</summary>
public sealed record CodeSet(string? Nwc, string? LscPrimary, string? LscBackup)
{
    public bool Configured => !string.IsNullOrWhiteSpace(Nwc);

    /// <summary>Changes when any code changes, so the runtime knows to rebuild its engine. Never logged.</summary>
    public string Fingerprint => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes($"{Nwc}\n{LscPrimary}\n{LscBackup}")));

    /// <summary>The engine's environment view of the codes (LSC_URI_* builds the swap providers).</summary>
    public IReadOnlyDictionary<string, string?> Environment() => new Dictionary<string, string?>(StringComparer.Ordinal)
    {
        ["NWC_URI"] = Nwc,
        ["LSC_URI_PRIMARY"] = LscPrimary,
        ["LSC_URI_BACKUP"] = LscBackup,
    };

    public override string ToString() => $"CodeSet {{ NWC_URI = {(Configured ? "set" : "unset")}, LSC_URI_PRIMARY = {(string.IsNullOrWhiteSpace(LscPrimary) ? "unset" : "set")}, LSC_URI_BACKUP = {(string.IsNullOrWhiteSpace(LscBackup) ? "unset" : "set")} }}";
}

/// <summary>
/// Reading, checking and encrypting the codes. A code is saved only after it passed its
/// check: the NWC code must parse, its wallet must answer as receive-only (the engine's
/// fail-closed preflight refuses a wallet that advertises spend methods) and accept a signed
/// request; a Lightning Swap Connect code must parse. Error messages never quote a code.
/// </summary>
public static class StoreCodes
{
    /// <summary>The codes in the settings, decrypted with <paramref name="decrypt"/> (nopCommerce's IEncryptionService).</summary>
    public static CodeSet Read(OpenReceivePaymentSettings settings, Func<string, string> decrypt)
    {
        string? Open(string? cipher) => string.IsNullOrWhiteSpace(cipher) ? null : decrypt(cipher);
        return new CodeSet(Open(settings.NwcUriEncrypted), Open(settings.LscUriPrimaryEncrypted), Open(settings.LscUriBackupEncrypted));
    }

    /// <summary>A parse error for an NWC code, or null when it parses. Never quotes the code.</summary>
    public static string? NwcFormatError(string code)
    {
        try
        {
            NwcUri.Parse(code.Trim());
            return null;
        }
        catch (NwcUriParseException e)
        {
            return $"This is not a valid NWC code: {SecretSafeDiagnostics.Text(e.Message)}. Get a receive-only code: {NwcUri.CodeHelpUrl}";
        }
    }

    /// <summary>A parse error for a Lightning Swap Connect code, or null when it parses. Never quotes the code.</summary>
    public static string? LscFormatError(string code)
    {
        try
        {
            LscUri.Parse(code.Trim());
            return null;
        }
        catch (Exception e)
        {
            return $"This is not a valid Lightning Swap Connect code: {SecretSafeDiagnostics.Text(LscUri.Redact(e.Message))}";
        }
    }

    /// <summary>
    /// Proves a wallet is usable before its code is saved: the receive-only preflight, then one
    /// signed read (a wallet publishes its methods to anyone, so only a signed request proves
    /// it accepts this code's secret). Returns null on success, or a message safe to show.
    /// </summary>
    public static async Task<string?> CheckWalletAsync(IReceiveNwcClient client, CancellationToken cancellationToken = default)
    {
        try
        {
            var service = await Service.CreateAsync(client, new ServiceOptions
            {
                DisablePrices = true,
                SwapProviders = Array.Empty<ISwapProvider>(),
                Environment = new Dictionary<string, string?>(),
            }, cancellationToken).ConfigureAwait(false);
            await Doctor.ProveCodeAcceptedAsync(service.NwcClient, cancellationToken).ConfigureAwait(false);
            return null;
        }
        catch (Exception e) when (e is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
        {
            return "The wallet check failed: " + Reconciler.SanitizeFailureMessage(e);
        }
    }
}
