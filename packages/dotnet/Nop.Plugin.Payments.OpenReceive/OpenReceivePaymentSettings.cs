using Nop.Core.Configuration;

namespace Nop.Plugin.Payments.OpenReceive;

/// <summary>
/// The plugin's settings, shared by every store of the installation. Each code is encrypted
/// with nopCommerce's IEncryptionService (the installation's encryption key) and saved only
/// after the wallet answered as receive-only; the admin page never shows a saved code again.
/// </summary>
public class OpenReceivePaymentSettings : ISettings
{
    /// <summary>The receive-only NWC code, encrypted.</summary>
    public string NwcUriEncrypted { get; set; } = string.Empty;

    /// <summary>The primary Lightning Swap Connect code (optional swaps), encrypted.</summary>
    public string LscUriPrimaryEncrypted { get; set; } = string.Empty;

    /// <summary>The backup Lightning Swap Connect code, encrypted.</summary>
    public string LscUriBackupEncrypted { get; set; } = string.Empty;
}
