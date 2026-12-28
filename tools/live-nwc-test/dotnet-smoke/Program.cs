// The .NET engine's live smokes, the twins of php-smoke.php and swap-service.php:
//
//   nwc   the receive-only preflight on the wallet in NWC_URI and, with
//         OPENRECEIVE_LIVE_CREATE_INVOICE=1, one invoice, looked for through the
//         production reconcile path
//   swap  the provider in LSC_URI_PRIMARY (and LSC_URI_BACKUP): its coin list and one
//         price, never an order
//
// This is the client the BTCPay Server and nopCommerce plugins and OpenReceive.AspNetCore
// all use. Run through ../dotnet-smoke.sh, which gives it the codes on stdin as NAME=value
// lines: they are never in argv, the container's environment or this program's output.
using OpenReceive.Nwc;
using OpenReceive.Server;
using OpenReceive.Swaps;
using OpenReceive.Wallet;

var mode = args.FirstOrDefault();
var codes = new Dictionary<string, string?>(StringComparer.Ordinal);
while (Console.ReadLine() is { } line)
{
    var separator = line.IndexOf('=');
    if (separator > 0) codes[line[..separator]] = line[(separator + 1)..];
}

try
{
    return mode switch
    {
        "nwc" => await Nwc(codes),
        "swap" => await Swap(codes),
        _ => throw new ArgumentException("usage: dotnet-smoke <nwc|swap>"),
    };
}
catch (Exception e)
{
    // One redacted line, whatever failed.
    var text = SecretSafeDiagnostics.Text($"{e.GetType().Name}: {e.Message}");
    foreach (var value in codes.Values)
    {
        if (!string.IsNullOrEmpty(value)) text = text.Replace(value, "[REDACTED]", StringComparison.Ordinal);
    }
    Console.Error.WriteLine(text);
    return 1;
}

static async Task<int> Nwc(IReadOnlyDictionary<string, string?> codes)
{
    // The service's constructor path is the fail-closed receive-only preflight, as at boot.
    var client = Service.ConnectFromEnvironment(codes);
    await using var service = await Service.CreateAsync(client, new ServiceOptions
    {
        Environment = codes,
        DisablePrices = true,
        SwapProviders = [],
    });
    Console.WriteLine($"Connection: {client.Connection.Redacted}");
    Console.WriteLine(".NET NWC preflight ready: true");

    if (Environment.GetEnvironmentVariable("OPENRECEIVE_LIVE_CREATE_INVOICE") != "1")
    {
        Console.WriteLine("OPENRECEIVE_LIVE_CREATE_INVOICE is not 1; skipping .NET invoice creation.");
        return 0;
    }

    const long amountMsats = 1000;
    var invoice = NwcNormalize.MakeInvoice(await client.MakeInvoiceAsync(NwcNormalize.ToMakeInvoiceParams(
        new MakeInvoiceRequest { AmountMsats = amountMsats, Description = "OpenReceive .NET live smoke" })));
    if (invoice.AmountMsats != amountMsats)
    {
        throw new InvalidOperationException($"The wallet made an invoice for {invoice.AmountMsats} msats, not {amountMsats}.");
    }
    Console.WriteLine($"Created .NET live invoice payment hash prefix: {invoice.PaymentHash[..8]}...");

    var checks = await service.ReconcilePaymentsAsync(
        [(invoice.PaymentHash, invoice.CreatedAt ?? DateTimeOffset.UtcNow.ToUnixTimeSeconds())]);
    // A walk that did not finish leaves the hash out: that proves nothing.
    var status = checks.Count == 1 ? (string?)checks[0]["status"] : "scan_incomplete";
    Console.WriteLine($"Initial .NET payment status via production reconcile: {status}");
    return 0;
}

static async Task<int> Swap(IReadOnlyDictionary<string, string?> codes)
{
    // 100,000 sats: above every listed coin's minimum when this was written.
    const long priceForMsats = 100_000_000;
    // A price the provider declined for the amount or the pair is still an answer.
    string[] answeredWithoutAPrice = ["amount_too_small", "amount_too_large", "pair_temporarily_unavailable"];

    // As the engine's own client: a provider that answers with a redirect fails here too.
    using var http = new HttpClient(new SocketsHttpHandler { AllowAutoRedirect = false });
    var providers = Service.ProvidersFromEnvironment(codes, http);
    if (providers.Count == 0) throw new InvalidOperationException("No swap code reached the .NET smoke.");
    Console.WriteLine(".NET swap service check (read-only: the coin list and one price; no order is made).");
    for (var i = 0; i < providers.Count; i++)
    {
        var assets = (await providers[i].SupportedPayInAssetsAsync(CancellationToken.None)).Order(StringComparer.Ordinal).ToList();
        if (assets.Count == 0) throw new InvalidOperationException($"Swap provider {i + 1} listed no coins.");
        var asset = assets.Contains("USDT_TRON") ? "USDT_TRON" : assets[0];
        var quote = await providers[i].QuoteAsync(new SwapQuoteInput(asset, priceForMsats), CancellationToken.None);
        var reason = quote.UnavailableReason ?? "";
        if (!quote.Available && !answeredWithoutAPrice.Contains(reason))
        {
            throw new InvalidOperationException($"Swap provider {i + 1} gave no price for {asset}: {reason}.");
        }
        Console.WriteLine($"Swap provider {i + 1} of {providers.Count}: {assets.Count} coins listed; "
            + $"price read for {asset}: {(quote.Available ? "available" : $"not available ({reason})")}.");
    }
    Console.WriteLine($"Swap service answered the .NET engine: {providers.Count} provider(s), no order made.");
    return 0;
}
