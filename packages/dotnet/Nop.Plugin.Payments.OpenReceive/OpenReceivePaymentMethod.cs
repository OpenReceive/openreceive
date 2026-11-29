using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
// IWebHelper is in Nop.Core on nopCommerce 4.90 and in Nop.Services.Helpers on 5.00.
using Nop.Core;
using Nop.Core.Domain.Orders;
using Nop.Core.Domain.Payments;
using Nop.Core.Domain.ScheduleTasks;
using Nop.Plugin.Payments.OpenReceive.Services;
using Nop.Services.Configuration;
using Nop.Services.Helpers;
using Nop.Services.Localization;
using Nop.Services.Payments;
using Nop.Services.Plugins;
using Nop.Services.ScheduleTasks;
using Nop.Web.Framework.Components;

namespace Nop.Plugin.Payments.OpenReceive;

/// <summary>
/// Bitcoin Lightning (OpenReceive): a redirection payment method. Placing the order leaves it
/// awaiting payment (Pending) and sends the customer to the store's own pay page, where the
/// checkout shows a Lightning invoice (and, with a swap provider configured, USDT, USDC, SOL
/// and ETH). The order is marked paid when the invoice settles in the merchant's wallet.
/// </summary>
public class OpenReceivePaymentMethod(
    ISettingService settingService,
    ILocalizationService localizationService,
    IScheduleTaskService scheduleTaskService,
    IWebHelper webHelper,
    IHttpContextAccessor httpContextAccessor,
    StoreRuntime runtime,
    IStoreOrders storeOrders) : BasePlugin, IPaymentMethod
{
    public Task<ProcessPaymentResult> ProcessPaymentAsync(ProcessPaymentRequest processPaymentRequest) =>
        Task.FromResult(new ProcessPaymentResult { NewPaymentStatus = PaymentStatus.Pending });

    /// <summary>Sends the customer to the order's pay page.</summary>
    public Task PostProcessPaymentAsync(PostProcessPaymentRequest postProcessPaymentRequest)
    {
        httpContextAccessor.HttpContext?.Response.Redirect(PayPageUrl(postProcessPaymentRequest.Order));
        return Task.CompletedTask;
    }

    public string PayPageUrl(Order order) => $"{webHelper.GetStoreLocation()}{OpenReceiveDefaults.PayPath}/{order.OrderGuid:D}";

    /// <summary>Hidden until a wallet code is saved, and when the store's currencies cannot be priced.</summary>
    public async Task<bool> HidePaymentMethodAsync(IList<ShoppingCartItem> cart)
    {
        if (!(await runtime.CodesAsync()).Configured) return true;
        var currencies = OrderRules.PriceCurrencies(await storeOrders.PrimaryCurrencyCodeAsync(), await storeOrders.StoreCurrencyCodesAsync());
        return currencies.Count == 0;
    }

    public Task<decimal> GetAdditionalHandlingFeeAsync(IList<ShoppingCartItem> cart) => Task.FromResult(decimal.Zero);

    public Task<CapturePaymentResult> CaptureAsync(CapturePaymentRequest capturePaymentRequest) =>
        Task.FromResult(new CapturePaymentResult { Errors = new[] { "Capture is not supported: a Lightning payment settles once." } });

    public Task<RefundPaymentResult> RefundAsync(RefundPaymentRequest refundPaymentRequest) =>
        Task.FromResult(new RefundPaymentResult { Errors = new[] { "Refund from your own wallet; OpenReceive's code is receive-only." } });

    public Task<VoidPaymentResult> VoidAsync(VoidPaymentRequest voidPaymentRequest) =>
        Task.FromResult(new VoidPaymentResult { Errors = new[] { "Void is not supported." } });

    public Task<ProcessPaymentResult> ProcessRecurringPaymentAsync(ProcessPaymentRequest processPaymentRequest) =>
        Task.FromResult(new ProcessPaymentResult { Errors = new[] { "Recurring payments are not supported." } });

    public Task<CancelRecurringPaymentResult> CancelRecurringPaymentAsync(CancelRecurringPaymentRequest cancelPaymentRequest) =>
        Task.FromResult(new CancelRecurringPaymentResult { Errors = new[] { "Recurring payments are not supported." } });

    /// <summary>An order still awaiting payment shows nopCommerce's "Complete payment" button, which opens the pay page again.</summary>
    public Task<bool> CanRePostProcessPaymentAsync(Order order)
    {
        ArgumentNullException.ThrowIfNull(order);
        return Task.FromResult(OrderRules.IsPayable(order));
    }

    public Task<IList<string>> ValidatePaymentFormAsync(IFormCollection form) => Task.FromResult<IList<string>>(new List<string>());

    public Task<ProcessPaymentRequest> GetPaymentInfoAsync(IFormCollection form) => Task.FromResult(new ProcessPaymentRequest());

    public override string GetConfigurationPageUrl() => $"{webHelper.GetStoreLocation()}Admin/PaymentOpenReceive/Configure";

    public Type GetPublicViewComponent() => typeof(PaymentInfoViewComponent);

    public Task<string> GetPaymentMethodDescriptionAsync() => localizationService.GetResourceAsync(OpenReceiveDefaults.LocalePrefix + "PaymentMethodDescription");

    public override async Task InstallAsync()
    {
        await settingService.SaveSettingAsync(new OpenReceivePaymentSettings());
        await localizationService.AddOrUpdateLocaleResourceAsync(new Dictionary<string, string>
        {
            [OpenReceiveDefaults.LocalePrefix + "PaymentMethodDescription"] = "Pay with Bitcoin over Lightning. You will see the invoice on the next page.",
        });
        if (await scheduleTaskService.GetTaskByTypeAsync(OpenReceiveDefaults.ReconcileTaskType) is null)
        {
            await scheduleTaskService.InsertTaskAsync(new ScheduleTask
            {
                Name = OpenReceiveDefaults.ReconcileTaskName,
                Type = OpenReceiveDefaults.ReconcileTaskType,
                Seconds = OpenReceiveDefaults.ReconcileTaskSeconds,
                Enabled = true,
                LastEnabledUtc = DateTime.UtcNow,
                StopOnError = false,
            });
        }
        await base.InstallAsync();
    }

    /// <summary>Forgets the codes and removes the scheduled task. The payment tables stay (see Data/SchemaMigration).</summary>
    public override async Task UninstallAsync()
    {
        await settingService.DeleteSettingAsync<OpenReceivePaymentSettings>();
        await localizationService.DeleteLocaleResourcesAsync(OpenReceiveDefaults.LocalePrefix);
        if (await scheduleTaskService.GetTaskByTypeAsync(OpenReceiveDefaults.ReconcileTaskType) is { } task)
        {
            await scheduleTaskService.DeleteTaskAsync(task);
        }
        runtime.Invalidate();
        await base.UninstallAsync();
    }

    public bool SupportCapture => false;
    public bool SupportPartiallyRefund => false;
    public bool SupportRefund => false;
    public bool SupportVoid => false;
    public RecurringPaymentType RecurringPaymentType => RecurringPaymentType.NotSupported;
    public PaymentMethodType PaymentMethodType => PaymentMethodType.Redirection;
    public bool SkipPaymentInfo => true;
}

/// <summary>The checkout's payment info step is skipped (<see cref="OpenReceivePaymentMethod.SkipPaymentInfo"/>); nopCommerce still asks for a component.</summary>
public class PaymentInfoViewComponent : NopViewComponent
{
    public IViewComponentResult Invoke() => Content(string.Empty);
}
