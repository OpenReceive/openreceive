namespace Nop.Plugin.Payments.OpenReceive.Models;

/// <summary>
/// The admin configuration page. The code fields are input only: a saved code is never sent
/// back to the browser, only whether one is saved.
/// </summary>
public record ConfigurationModel
{
    public string? NwcUri { get; set; }
    public string? LscUriPrimary { get; set; }
    public string? LscUriBackup { get; set; }
    public bool RemoveLscPrimary { get; set; }
    public bool RemoveLscBackup { get; set; }

    public bool NwcSaved { get; set; }
    public bool LscPrimarySaved { get; set; }
    public bool LscBackupSaved { get; set; }
    public IReadOnlyList<string> Status { get; set; } = Array.Empty<string>();
    public string? TestInvoice { get; set; }
    public IReadOnlyList<string> Errors { get; set; } = Array.Empty<string>();
}

/// <summary>The pay page for one order.</summary>
public record PayModel
{
    public int OrderId { get; init; }
    public string OrderNumber { get; init; } = "";
    public bool Paid { get; init; }
    public bool Payable { get; init; }
    public string ApiPrefix { get; init; } = "";
    public string ContentPath { get; init; } = "";
    public string AntiforgeryToken { get; init; } = "";
    public string AntiforgeryHeader { get; init; } = "";
    public string? OrderDetailsUrl { get; init; }
    public string AssetVersion { get; init; } = "";
}
