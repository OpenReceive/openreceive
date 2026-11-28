using Microsoft.AspNetCore.Mvc;
using Nop.Plugin.Payments.OpenReceive.Models;
using Nop.Plugin.Payments.OpenReceive.Services;
using Nop.Services.Configuration;
using Nop.Services.Messages;
using Nop.Services.Security;
using Nop.Web.Framework;
using Nop.Web.Framework.Controllers;
using Nop.Web.Framework.Mvc.Filters;
using OpenReceive.Server;

namespace Nop.Plugin.Payments.OpenReceive.Controllers;

/// <summary>
/// The admin configuration page (Configuration → Payment methods → Bitcoin Lightning
/// (OpenReceive) → Configure): paste the receive-only NWC code and, for optional swaps, the
/// Lightning Swap Connect codes. A code is checked before it is saved, saved encrypted, and
/// never shown again; the page reports each as saved or not and runs the engine's doctor.
/// </summary>
[AuthorizeAdmin]
[Area(AreaNames.ADMIN)]
[AutoValidateAntiforgeryToken]
public class PaymentOpenReceiveController(
    ISettingService settingService,
    IEncryptionService encryptionService,
    INotificationService notificationService,
    StoreRuntime runtime) : BasePaymentController
{
    private const string ViewPath = "~/Plugins/Payments.OpenReceive/Views/Configure.cshtml";

    /// <summary>How long the page waits for the wallet before it reports it unreachable.</summary>
    private static readonly TimeSpan WalletTimeout = TimeSpan.FromSeconds(20);

    [HttpGet]
    [CheckPermission(StandardPermission.Configuration.MANAGE_PAYMENT_METHODS)]
    public async Task<IActionResult> Configure() => View(ViewPath, await ModelAsync(new ConfigurationModel(), withStatus: true));

    [HttpPost, ActionName("Configure")]
    [FormValueRequired("save")]
    [CheckPermission(StandardPermission.Configuration.MANAGE_PAYMENT_METHODS)]
    public async Task<IActionResult> Save(ConfigurationModel input)
    {
        var settings = await settingService.LoadSettingAsync<OpenReceivePaymentSettings>();
        var errors = new List<string>();
        var changed = false;

        if (!string.IsNullOrWhiteSpace(input.NwcUri))
        {
            var code = input.NwcUri.Trim();
            var error = StoreCodes.NwcFormatError(code);
            if (error is null)
            {
                var client = runtime.WalletFactory(code);
                using var timeout = CancellationTokenSource.CreateLinkedTokenSource(HttpContext.RequestAborted);
                timeout.CancelAfter(WalletTimeout);
                error = await StoreCodes.CheckWalletAsync(client, timeout.Token);
                if (client is IAsyncDisposable disposable) await disposable.DisposeAsync();
            }
            if (error is null)
            {
                settings.NwcUriEncrypted = encryptionService.EncryptText(code);
                changed = true;
            }
            else
            {
                errors.Add("NWC code not saved. " + error);
            }
        }

        changed |= ApplyLsc(input.LscUriPrimary, input.RemoveLscPrimary, value => settings.LscUriPrimaryEncrypted = value, "Primary swap code", errors);
        changed |= ApplyLsc(input.LscUriBackup, input.RemoveLscBackup, value => settings.LscUriBackupEncrypted = value, "Backup swap code", errors);

        if (changed)
        {
            await settingService.SaveSettingAsync(settings);
            runtime.Invalidate();
            notificationService.SuccessNotification("Saved. Saved codes are never shown again.");
        }
        foreach (var error in errors) notificationService.ErrorNotification(error);
        // The posted codes are never rendered back.
        return View(ViewPath, await ModelAsync(new ConfigurationModel { Errors = errors }, withStatus: true));
    }

    [HttpPost, ActionName("Configure")]
    [FormValueRequired("test-invoice")]
    [CheckPermission(StandardPermission.Configuration.MANAGE_PAYMENT_METHODS)]
    public async Task<IActionResult> TestInvoice()
    {
        var model = await ModelAsync(new ConfigurationModel(), withStatus: false);
        try
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(HttpContext.RequestAborted);
            timeout.CancelAfter(WalletTimeout);
            model = model with { TestInvoice = await runtime.TestInvoiceAsync(timeout.Token) };
        }
        catch (Exception e) when (e is not OperationCanceledException || !HttpContext.RequestAborted.IsCancellationRequested)
        {
            notificationService.ErrorNotification("No test invoice: " + Reconciler.SanitizeFailureMessage(e));
        }
        return View(ViewPath, model);
    }

    private bool ApplyLsc(string? posted, bool remove, Action<string> set, string label, List<string> errors)
    {
        if (remove)
        {
            set(string.Empty);
            return true;
        }
        if (string.IsNullOrWhiteSpace(posted)) return false;
        var code = posted.Trim();
        if (StoreCodes.LscFormatError(code) is { } error)
        {
            errors.Add($"{label} not saved. {error}");
            return false;
        }
        set(encryptionService.EncryptText(code));
        return true;
    }

    private async Task<ConfigurationModel> ModelAsync(ConfigurationModel model, bool withStatus)
    {
        var settings = await settingService.LoadSettingAsync<OpenReceivePaymentSettings>();
        IReadOnlyList<string> status = Array.Empty<string>();
        if (withStatus)
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(HttpContext.RequestAborted);
            timeout.CancelAfter(WalletTimeout);
            try
            {
                status = await runtime.DoctorAsync(timeout.Token);
            }
            catch (Exception e) when (e is not OperationCanceledException || !HttpContext.RequestAborted.IsCancellationRequested)
            {
                status = new[] { "OpenReceive doctor", "  FAILED — " + Reconciler.SanitizeFailureMessage(e) };
            }
        }
        return model with
        {
            NwcUri = null,
            LscUriPrimary = null,
            LscUriBackup = null,
            NwcSaved = !string.IsNullOrWhiteSpace(settings.NwcUriEncrypted),
            LscPrimarySaved = !string.IsNullOrWhiteSpace(settings.LscUriPrimaryEncrypted),
            LscBackupSaved = !string.IsNullOrWhiteSpace(settings.LscUriBackupEncrypted),
            Status = status,
        };
    }
}
