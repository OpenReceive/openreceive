using System.Globalization;
using Nop.Core.Domain.Orders;
using Nop.Core.Domain.Payments;
using OpenReceive;

namespace Nop.Plugin.Payments.OpenReceive.Services;

/// <summary>
/// The pure rules between a nopCommerce order and the engine: which reference names it,
/// whether it is this plugin's and still payable, and what it costs. nopCommerce owns the
/// order and its total; the engine only ever asks.
/// </summary>
public static class OrderRules
{
    /// <summary>The engine reference for an order: its id.</summary>
    public static string Reference(Order order) => order.Id.ToString(CultureInfo.InvariantCulture);

    /// <summary>The order id a reference names, or null for anything that is not a positive id.</summary>
    public static int? OrderId(string? reference)
    {
        if (string.IsNullOrEmpty(reference) || reference.Length > 10 || reference[0] == '0') return null;
        foreach (var c in reference)
        {
            if (c is < '0' or > '9') return null;
        }
        return int.TryParse(reference, NumberStyles.None, CultureInfo.InvariantCulture, out var id) && id > 0 ? id : null;
    }

    /// <summary>An order placed with this payment method that nopCommerce has not deleted.</summary>
    public static bool IsOurs(Order? order) =>
        order is not null && !order.Deleted && string.Equals(order.PaymentMethodSystemName, OpenReceiveDefaults.SystemName, StringComparison.OrdinalIgnoreCase);

    /// <summary>Ours, still awaiting its payment, and not cancelled: the only orders a price is minted for.</summary>
    public static bool IsPayable(Order? order) =>
        IsOurs(order) && order!.PaymentStatus == PaymentStatus.Pending && order.OrderStatus != OrderStatus.Cancelled;

    /// <summary>
    /// What the order costs, as the customer saw it: the order total in the currency the
    /// customer checked out in (nopCommerce stores the total in the primary store currency
    /// with the rate it used), when the price feed quotes that currency; otherwise the total
    /// in the primary store currency. A decimal string with two places, never a float. Null
    /// for an order that is not payable, a non-positive total, or no quotable currency.
    /// </summary>
    public static OpenReceivePrice? PriceFor(Order? order, string? primaryCurrency, IReadOnlyCollection<string> priceCurrencies)
    {
        if (!IsPayable(order)) return null;
        var customerCurrency = Normalize(order!.CustomerCurrencyCode);
        var primary = Normalize(primaryCurrency);
        decimal total;
        string currency;
        if (customerCurrency is not null && order.CurrencyRate > 0 && priceCurrencies.Contains(customerCurrency))
        {
            currency = customerCurrency;
            total = customerCurrency == primary ? order.OrderTotal : order.OrderTotal * order.CurrencyRate;
        }
        else if (primary is not null && priceCurrencies.Contains(primary))
        {
            currency = primary;
            total = order.OrderTotal;
        }
        else
        {
            return null;
        }
        var rounded = Math.Round(total, 2, MidpointRounding.AwayFromZero);
        if (rounded <= 0) return null;
        return OpenReceivePrice.Of(currency, rounded.ToString("0.00", CultureInfo.InvariantCulture), "Order " + DisplayNumber(order));
    }

    /// <summary>The number the customer knows the order by.</summary>
    public static string DisplayNumber(Order order) =>
        string.IsNullOrWhiteSpace(order.CustomOrderNumber) ? order.Id.ToString(CultureInfo.InvariantCulture) : order.CustomOrderNumber;

    /// <summary>
    /// The currencies the engine prices in: the store's primary currency and every published
    /// one, kept only where the engine's price feed quotes them (it refuses a currency it
    /// cannot quote, for every order).
    /// </summary>
    public static IReadOnlyList<string> PriceCurrencies(string? primaryCurrency, IEnumerable<string?> storeCurrencies)
    {
        var quotable = new HashSet<string>(global::OpenReceive.Rates.Rates.PriceFeedVsCurrencies.Split(',').Select(c => c.ToUpperInvariant()), StringComparer.Ordinal);
        var result = new List<string>();
        foreach (var code in new[] { primaryCurrency }.Concat(storeCurrencies))
        {
            var normalized = Normalize(code);
            if (normalized is not null && quotable.Contains(normalized) && !result.Contains(normalized)) result.Add(normalized);
        }
        return result;
    }

    private static string? Normalize(string? currency)
    {
        var trimmed = currency?.Trim().ToUpperInvariant();
        return trimmed is { Length: 3 } && trimmed.All(c => c is >= 'A' and <= 'Z') ? trimmed : null;
    }
}
