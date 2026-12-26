#nullable enable
using System;
using System.Threading;
using System.Threading.Tasks;
using BTCPayServer.Data;
using BTCPayServer.Lightning;
using BTCPayServer.Plugins.OpenReceive.Settings;
using BTCPayServer.Services.Invoices;
using BTCPayServer.Services.Stores;
using NBitcoin;
using InvoiceStatus = BTCPayServer.Client.Models.InvoiceStatus;

namespace BTCPayServer.Plugins.OpenReceive.Swaps;

/// <summary>
/// Everything the swap rail needs to know about one BTCPay invoice, read once at the
/// boundary so <see cref="SwapService"/> stays a pure function of it (and testable
/// without BTCPay's repositories).
/// </summary>
public sealed record SwapInvoiceContext(
    string InvoiceId,
    string StoreId,
    string Status,
    bool Payable,
    bool TopUp,
    string? Bolt11,
    string? PaymentHash,
    long InvoiceAmountMsats,
    bool HasPartialPayments,
    long ExpiresAt,
    bool LightningNodeIsOpenReceive,
    decimal InvoicePrice = 0,
    string InvoiceCurrency = "");

public interface ISwapInvoiceSource
{
    Task<SwapInvoiceContext?> LoadAsync(string invoiceId, CancellationToken cancellationToken);
}

public interface ISwapSettingsSource
{
    Task<OpenReceiveStoreSettings> GetAsync(string storeId);
}

/// <summary>The BTCPay-backed source: invoice repository + store + the BTC-LN prompt's BOLT11.</summary>
public sealed class BtcPayInvoiceSource : ISwapInvoiceSource
{
    private readonly InvoiceRepository _invoices;
    private readonly StoreRepository _stores;
    private readonly OpenReceiveSettingsService _settings;

    public BtcPayInvoiceSource(InvoiceRepository invoices, StoreRepository stores, OpenReceiveSettingsService settings)
    {
        _invoices = invoices;
        _stores = stores;
        _settings = settings;
    }

    public async Task<SwapInvoiceContext?> LoadAsync(string invoiceId, CancellationToken cancellationToken)
    {
        var invoice = await _invoices.GetInvoice(invoiceId);
        if (invoice is null) return null;
        var store = await _stores.FindStore(invoice.StoreId);
        return store is null ? null : From(invoice, store);
    }

    public SwapInvoiceContext From(InvoiceEntity invoice, StoreData store)
    {
        var prompt = invoice.GetPaymentPrompt(_settings.LightningPaymentMethodId);
        var (bolt11, paymentHash, amountMsats) = ReadLightningInvoice(
            prompt is { Activated: true } ? prompt.Destination : null, _settings.BitcoinNetwork.NBitcoinNetwork);
        return new SwapInvoiceContext(
            invoice.Id,
            store.Id,
            invoice.Status.ToString(),
            invoice.Status == InvoiceStatus.New,
            invoice.IsUnsetTopUp(),
            bolt11,
            paymentHash,
            amountMsats,
            invoice.GetPayments(true).Count > 0,
            invoice.ExpirationTime.ToUnixTimeSeconds(),
            _settings.GetConnection(store) is not null,
            invoice.Price,
            invoice.Currency ?? string.Empty);
    }

    /// <summary>
    /// The Lightning invoice BTCPay shows, or nothing when there is none or this server
    /// cannot read it. Any Lightning node on the server can have made it, OpenReceive or not,
    /// and the checkout page reads it: a string no reader accepts means "no swaps for this
    /// invoice", never an exception, because BTCPay disables a plugin that throws there.
    /// </summary>
    public static (string? Bolt11, string? PaymentHash, long AmountMsats) ReadLightningInvoice(string? destination, Network network)
    {
        if (string.IsNullOrEmpty(destination) ||
            !BOLT11PaymentRequest.TryParse(destination, out var request, network) ||
            request?.PaymentHash is not { } hash)
        {
            return (null, null, 0);
        }
        return (destination, hash.ToString(), request.MinimumAmount.MilliSatoshi);
    }
}
