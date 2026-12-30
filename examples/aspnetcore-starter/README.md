# OpenReceive ASP.NET Core starter

A one-product shop on ASP.NET Core (Razor Pages and minimal APIs, .NET 10)
that takes Bitcoin payments over Lightning, paid straight into your own
wallet. Orders and payment attempts live in the shop's own database: SQLite
by default, or PostgreSQL, MySQL or SQL Server. There is no OpenReceive
account, no JavaScript build and no worker process: payments settle during
normal requests.

Optional swaps let customers pay with **USDT, USDC, SOL, and ETH** instead.
A swap provider you configure converts the payment to **BTC over Lightning**,
which settles into the same wallet. Available assets and networks depend on
the provider; swaps are optional.

## Run it

Requires Docker. The starter builds the OpenReceive .NET packages from this
repository (your own app installs `OpenReceive.AspNetCore` from NuGet), so
run it from a clone.

```sh
git clone https://github.com/OpenReceive/openreceive.git
cd openreceive/examples/aspnetcore-starter
cp env.example .env   # then fill in NWC_URI
docker compose up --build
```

`NWC_URI` is a receive-only code from your Lightning wallet
([get one](https://openreceive.org/get_a_nwc_code_to_receive_payments)). To
accept swaps, also set `LSC_URI_PRIMARY`
([set up a swap provider](https://openreceive.org/set_up_swap_provider)).
Without `NWC_URI` the server stops at start and says where to get one.

Open http://localhost:8080 and buy the sticker to see a Lightning invoice.
To check the setup, run doctor in the container:

```sh
docker compose exec web dotnet AspNetCoreStarter.dll openreceive doctor
```

It prints each code only as set or unset, the routes' mount, the tables and
the wallet check. `dotnet AspNetCoreStarter.dll openreceive reconcile` runs one
settlement pass. Payments settle on the next page load without it; a cron line
running it every minute settles a payer who pays and leaves a quiet shop.
`openreceive help` lists the other commands.

Without Docker, use the .NET 10 SDK. Unpack the release's
`standalone-checkout-<version>.tar.gz` into `wwwroot/openreceive-checkout/`
(`tar -xz --strip-components=1 -C wwwroot/openreceive-checkout`: the files sit
in one top folder inside the tarball), keep the codes in user-secrets, and run:

```sh
dotnet user-secrets set NWC_URI "nostr+walletconnect://..."
dotnet run
```

`dotnet run -- openreceive doctor` prints the same report.

### With the packages from NuGet

`AspNetCoreStarter.csproj` references `OpenReceive.AspNetCore` by its path in
this repository, so the starter runs the code beside it. Both packages are on
[nuget.org](https://www.nuget.org/packages/OpenReceive.AspNetCore). To build
this folder on its own, replace that `ProjectReference` with
`dotnet add package OpenReceive.AspNetCore`. The Dockerfile then no longer
needs the `packages/dotnet` and `skills` copy lines, and its build context can
be this folder.

## How it fits together

| File | What it does |
| --- | --- |
| `Program.cs` | Registration (`AddOpenReceive<ShopHost>`), the database connection, `POST /buy`, the routes under `/openreceive` (`MapOpenReceive`), and the `openreceive` commands (`TryRunOpenReceiveCommandAsync`) |
| `ShopHost.cs` | The three hooks: `AuthorizeAsync`, `AmountForAsync` and `OnPaidAsync` |
| `Shop.cs` | The product, the visitor cookie, and the `orders` table with OpenReceive's two tables from `PaymentsSchema.Statements(dialect)` |
| `Pages/` | The shop's pages. `Order.cshtml` renders the checkout |

The order's id is the payment reference. `AuthorizeAsync` lets only the
browser whose visitor cookie placed the order pay for it, and `OnPaidAsync`
marks the order paid inside the settlement transaction, with one guarded
`UPDATE` through `settlement.Session`. A stranger's browser gets a 404 for
someone else's order. The payment routes need no antiforgery token: the
engine refuses cross-site requests and accepts only JSON.

The tables are created at every start, and every statement is idempotent. An
app with EF Core migrations, FluentMigrator or DbUp runs the same statements
from a migration instead.

The checkout is the `<openreceive-checkout>` element, from the standalone
build attached to every GitHub release. The Dockerfile unpacks the release
that matches the engine's version into `wwwroot/openreceive-checkout/` (not
`wwwroot/openreceive/`, which would shadow the `/openreceive` routes).

### Another database

`Connect()` in `Program.cs` is the only line that names a driver. For
PostgreSQL, MySQL/MariaDB or SQL Server, add `Npgsql`, `MySqlConnector` or
`Microsoft.Data.SqlClient`, return that driver's connection from `Connect()`,
and set `ConnectionStrings__Shop`. The engine detects the dialect from the
connection, and `PaymentsSchema.Statements(dialect)` renders its tables for
it. The `orders` table in `Shop.cs` has a SQL Server variant already.

The full walkthrough is the [ASP.NET Core quickstart](https://openreceive.org/guides/quickstart-aspnetcore).
