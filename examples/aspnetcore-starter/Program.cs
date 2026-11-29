// A one-product ASP.NET Core shop that takes Bitcoin over Lightning with OpenReceive.
using System.Data.Common;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.Data.Sqlite;
using OpenReceive.AspNetCore;
using OpenReceive.Server;
using Shop;

var builder = WebApplication.CreateBuilder(args);

// SQLite by default (a file in the data volume under Docker). For PostgreSQL, MySQL or SQL
// Server, add the driver package and return its connection here instead:
// new NpgsqlConnection(cs), new MySqlConnection(cs) or new SqlConnection(cs).
var connectionString = builder.Configuration.GetConnectionString("Shop") ?? "Data Source=shop.sqlite3";
DbConnection Connect() => new SqliteConnection(connectionString);

builder.Services.AddSingleton(new ShopDb(Connect));
builder.Services.AddRazorPages();
builder.Services.AddMemoryCache();
// NWC_URI, LSC_URI_PRIMARY and LSC_URI_BACKUP come from configuration: user-secrets in
// Development, environment variables in production. At start the engine checks that the
// wallet code cannot spend, and the app refuses to boot when it can.
builder.Services.AddOpenReceive<ShopHost>(options =>
{
    // OpenReceive's payment rows live in the shop's own database.
    options.UseConnection(_ => Connect());
    // A per-IP cap on new invoices (60 an hour), for a public shop.
    options.RateLimiting = new RateLimitingOptions();
});
// Behind a reverse proxy the cap must count the payer's address, not the proxy's. The
// defaults trust a proxy on this machine only; add yours to KnownProxies or KnownIPNetworks.
builder.Services.Configure<ForwardedHeadersOptions>(options =>
    options.ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto);

var app = builder.Build();

await app.Services.GetRequiredService<ShopDb>().CreateTablesAsync();

app.UseForwardedHeaders();
// The standalone checkout lives in wwwroot/openreceive-checkout/. Not wwwroot/openreceive/:
// a folder there would shadow the /openreceive routes.
app.UseStaticFiles();
app.MapRazorPages();

app.MapPost("/buy", async (HttpContext context, ShopDb db) =>
{
    var id = await db.CreateOrderAsync(Visitor.Ensure(context), context.RequestAborted);
    context.Response.Headers.Location = $"/orders/{id}";
    return Results.StatusCode(StatusCodes.Status303SeeOther);
});

app.MapGet("/health", () => "ok");

// The payment routes the checkout calls: checkouts/prepare, checkouts, payments/check,
// swaps/*, rates. The payment routes need no antiforgery token: the engine refuses
// cross-site requests and accepts only JSON bodies.
app.MapOpenReceive("/openreceive");

// The OpenReceive commands, run instead of the web server:
//   doctor     each code only as set or unset, the host, the real mount, the tables, the wallet preflight
//   reconcile  one gated settlement pass, for a cron job (a payer who pays and leaves a quiet shop)
// `dotnet run -- openreceive doctor`, or `dotnet AspNetCoreStarter.dll openreceive doctor` in the
// container; `openreceive help` lists the rest (notifications, install, skills).
if (await app.TryRunOpenReceiveCommandAsync(args)) return;

app.Run();
