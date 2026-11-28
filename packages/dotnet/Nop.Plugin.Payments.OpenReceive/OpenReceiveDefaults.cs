namespace Nop.Plugin.Payments.OpenReceive;

/// <summary>The plugin's fixed names: its system name, routes, cookie and scheduled task.</summary>
public static class OpenReceiveDefaults
{
    /// <summary>The plugin's system name (plugin.json), also the order's PaymentMethodSystemName.</summary>
    public const string SystemName = "Payments.OpenReceive";

    /// <summary>Where the engine's JSON routes are mounted on the store.</summary>
    public const string ApiPrefix = "/openreceive";

    /// <summary>The persistent pay page, by the order's GUID: /openreceive-pay/{orderGuid}.</summary>
    public const string PayPath = "openreceive-pay";

    public const string PayRouteName = "Plugin.Payments.OpenReceive.Pay";

    /// <summary>The header the pay page's checkout sends nopCommerce's antiforgery token in (ASP.NET Core's default).</summary>
    public const string AntiforgeryHeader = "RequestVerificationToken";

    /// <summary>The data-protected cookie naming the orders whose pay page this browser opened.</summary>
    public const string GrantsCookie = ".Nop.OpenReceive.Orders";

    /// <summary>The data protection purpose of <see cref="GrantsCookie"/>.</summary>
    public const string GrantsPurpose = "Nop.Plugin.Payments.OpenReceive.Grants.v1";

    /// <summary>The settlement backstop for customers who leave the pay page before their payment settles.</summary>
    public const string ReconcileTaskName = "OpenReceive: settle Lightning payments";

    /// <summary>The scheduled task's type name, as nopCommerce's ScheduleTask table stores it.</summary>
    public static string ReconcileTaskType => typeof(Services.ReconcileTask).FullName + ", " + typeof(Services.ReconcileTask).Assembly.GetName().Name;

    /// <summary>Five minutes, as the other cart plugins advise for their cron backstop.</summary>
    public const int ReconcileTaskSeconds = 300;

    /// <summary>How far back the repair pass looks for a settled payment whose order is still unpaid.</summary>
    public const int RepairLookbackDays = 30;

    /// <summary>Where the standalone checkout files are served from: the plugin folder's Content/.</summary>
    public const string ContentPath = "/Plugins/Payments.OpenReceive/Content/";

    public const string LocalePrefix = "Plugins.Payments.OpenReceive.";
}
