using Nop.Core.Domain.Orders;
using Nop.Core.Domain.Payments;
using Nop.Plugin.Payments.OpenReceive.Services;

namespace Nop.Plugin.Payments.OpenReceive.Tests;

public sealed class OrderRulesTests
{
    public static Order NewOrder(int id = 7, decimal total = 12.5m, string currency = "USD", decimal rate = 1m) => new()
    {
        Id = id,
        OrderGuid = Guid.NewGuid(),
        CustomerId = 41,
        PaymentMethodSystemName = OpenReceiveDefaults.SystemName,
        PaymentStatus = PaymentStatus.Pending,
        OrderStatus = OrderStatus.Pending,
        OrderTotal = total,
        CustomerCurrencyCode = currency,
        CurrencyRate = rate,
        CustomOrderNumber = id.ToString(System.Globalization.CultureInfo.InvariantCulture),
    };

    private static readonly string[] UsdEur = { "USD", "EUR" };

    [Theory]
    [InlineData("1", 1)]
    [InlineData("2147483647", 2147483647)]
    [InlineData("0", null)]
    [InlineData("07", null)]
    [InlineData("-1", null)]
    [InlineData("1.0", null)]
    [InlineData(" 1", null)]
    [InlineData("2147483648", null)]
    [InlineData("12345678901", null)]
    [InlineData("", null)]
    [InlineData("１", null)]
    public void AReferenceIsAPositiveOrderId(string reference, int? expected) => Assert.Equal(expected, OrderRules.OrderId(reference));

    [Fact]
    public void TwoPricesAreOneOnlyInTheSameCurrencyAndAmount()
    {
        static global::OpenReceive.OpenReceivePrice Price(string currency, string value) => global::OpenReceive.OpenReceivePrice.Of(currency, value);
        Assert.True(OrderRules.SamePrice(Price("USD", "7.00"), Price("USD", "7")));
        Assert.True(OrderRules.SamePrice(Price("USD", "7.5"), Price("USD", "7.50")));
        Assert.False(OrderRules.SamePrice(Price("USD", "7.00"), Price("USD", "7.01")));
        Assert.False(OrderRules.SamePrice(Price("USD", "7.00"), Price("EUR", "7.00")));
        Assert.False(OrderRules.SamePrice(Price("USD", "7.00"), Price("usd", "7.00")));
        // Missing or unreadable on either side is never a match.
        Assert.False(OrderRules.SamePrice(null, Price("USD", "7.00")));
        Assert.False(OrderRules.SamePrice(Price("USD", "7.00"), null));
        Assert.False(OrderRules.SamePrice(null, null));
        Assert.False(OrderRules.SamePrice(Price("USD", "seven"), Price("USD", "seven")));
        Assert.False(OrderRules.SamePrice(Price("USD", "7e0"), Price("USD", "7")));
    }

    [Fact]
    public void ThePaidPriceIsReadFromTheAttemptsCommittedCheckout()
    {
        var checkout = System.Text.Json.Nodes.JsonNode.Parse("""{"fiat_quote":{"fiat":{"currency":"USD","value":"10.00"},"btc_fiat_price":"50000.00"}}""")!.AsObject();
        var paid = OrderRules.PaidPrice(checkout);
        Assert.Equal("USD", paid!.Currency);
        Assert.Equal("10.00", paid.Value);
        Assert.Equal("10.00 USD", OrderRules.PriceLabel(paid));
        Assert.Null(OrderRules.PaidPrice(null));
        Assert.Null(OrderRules.PaidPrice(new System.Text.Json.Nodes.JsonObject()));
        Assert.Null(OrderRules.PaidPrice(System.Text.Json.Nodes.JsonNode.Parse("""{"fiat_quote":{"fiat":{"currency":"USD","value":10}}}""")!.AsObject()));
        Assert.Equal("an unknown amount", OrderRules.PriceLabel(null));
    }

    [Fact]
    public void AnOrderIsPricedInItsOwnTwoCurrenciesOnly()
    {
        var order = NewOrder(total: 12.50m, currency: "AUD", rate: 1.6m);
        Assert.Equal("20.00", OrderRules.PriceIn(order, "USD", "AUD")!.Value);
        Assert.Equal("12.50", OrderRules.PriceIn(order, "USD", "USD")!.Value);
        Assert.Null(OrderRules.PriceIn(order, "USD", "EUR"));
        Assert.Null(OrderRules.PriceIn(order, "USD", null));
        // Whatever its status: a settled payment is compared with the order as it is.
        order.PaymentStatus = PaymentStatus.Paid;
        Assert.Equal("20.00", OrderRules.PriceIn(order, "USD", "AUD")!.Value);
        Assert.Null(OrderRules.PriceIn(NewOrder(total: 0m), "USD", "USD"));
    }

    [Fact]
    public void TheReferenceIsTheOrderId() => Assert.Equal("7", OrderRules.Reference(NewOrder()));

    [Fact]
    public void OnlyThisPluginsLiveOrdersArePayable()
    {
        Assert.True(OrderRules.IsPayable(NewOrder()));
        Assert.False(OrderRules.IsPayable(null));
        Assert.False(OrderRules.IsPayable(NewOrder().WithMethod("Payments.CheckMoneyOrder")));
        var deleted = NewOrder();
        deleted.Deleted = true;
        Assert.False(OrderRules.IsOurs(deleted));
        var paid = NewOrder();
        paid.PaymentStatus = PaymentStatus.Paid;
        Assert.True(OrderRules.IsOurs(paid));
        Assert.False(OrderRules.IsPayable(paid));
        var cancelled = NewOrder();
        cancelled.OrderStatus = OrderStatus.Cancelled;
        Assert.False(OrderRules.IsPayable(cancelled));
        var refunded = NewOrder();
        refunded.PaymentStatus = PaymentStatus.Refunded;
        Assert.False(OrderRules.IsPayable(refunded));
        // nopCommerce compares system names without case.
        Assert.True(OrderRules.IsPayable(NewOrder().WithMethod("payments.openreceive")));
    }

    [Fact]
    public void ThePriceIsTheTotalInThePrimaryCurrency()
    {
        var price = OrderRules.PriceFor(NewOrder(total: 12.5m), "USD", UsdEur)!;
        Assert.Equal("USD", price.Currency);
        Assert.Equal("12.50", price.Value);
        Assert.Null(price.Sats);
        Assert.Equal("Order 7", price.Description);
    }

    [Fact]
    public void ACustomerCurrencyIsChargedAtTheOrdersOwnRate()
    {
        // nopCommerce stores the total in the primary currency and the rate the customer saw.
        var price = OrderRules.PriceFor(NewOrder(total: 10.00m, currency: "EUR", rate: 0.9234m), "USD", UsdEur)!;
        Assert.Equal("EUR", price.Currency);
        Assert.Equal("9.23", price.Value);
        // Half a cent rounds away from zero, in decimal arithmetic.
        Assert.Equal("1.01", OrderRules.PriceFor(NewOrder(total: 1.00m, currency: "EUR", rate: 1.005m), "USD", UsdEur)!.Value);
    }

    [Fact]
    public void ACurrencyThePriceFeedCannotQuoteFallsBackToThePrimaryOne()
    {
        var price = OrderRules.PriceFor(NewOrder(total: 20m, currency: "XOF", rate: 600m), "USD", UsdEur)!;
        Assert.Equal("USD", price.Currency);
        Assert.Equal("20.00", price.Value);
        Assert.Null(OrderRules.PriceFor(NewOrder(currency: "XOF"), "XOF", UsdEur));
    }

    [Fact]
    public void NothingIsPricedForAnOrderThatIsNotPayable()
    {
        var paid = NewOrder();
        paid.PaymentStatus = PaymentStatus.Paid;
        Assert.Null(OrderRules.PriceFor(paid, "USD", UsdEur));
        Assert.Null(OrderRules.PriceFor(NewOrder(total: 0m), "USD", UsdEur));
        Assert.Null(OrderRules.PriceFor(NewOrder(total: 0.004m), "USD", UsdEur));
        Assert.Null(OrderRules.PriceFor(null, "USD", UsdEur));
    }

    [Fact]
    public void ACustomOrderNumberNamesThePurchase()
    {
        var order = NewOrder();
        order.CustomOrderNumber = "2026-0042";
        Assert.Equal("Order 2026-0042", OrderRules.PriceFor(order, "USD", UsdEur)!.Description);
    }

    [Fact]
    public void ThePriceCurrenciesAreTheStoresQuotableOnes()
    {
        Assert.Equal(new[] { "USD", "EUR", "GBP" }, OrderRules.PriceCurrencies("usd", new[] { "EUR", "USD", "XOF", "GBP", null, "", "EURO" }));
        Assert.Equal(new[] { "EUR" }, OrderRules.PriceCurrencies("XOF", new[] { "EUR" }));
        Assert.Empty(OrderRules.PriceCurrencies("XOF", Array.Empty<string>()));
    }
}

internal static class OrderTestExtensions
{
    public static Order WithMethod(this Order order, string systemName)
    {
        order.PaymentMethodSystemName = systemName;
        return order;
    }
}
