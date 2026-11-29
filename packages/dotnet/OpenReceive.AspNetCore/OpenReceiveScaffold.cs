using System.Globalization;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using OpenReceive.AspNetCore.Generated;
using OpenReceive.Server;
using OpenReceive.Storage;

namespace OpenReceive.AspNetCore;

/// <summary>
/// <c>openreceive install</c>: writes <c>OpenReceiveHost.cs</c> (the three hooks, the two
/// generated placeholders marked, the fulfillment note as comments) and the migration for the
/// engine's two tables, then names the Program.cs lines to add. With a DbContext the migration
/// is an EF Core migration whose DDL follows the provider it runs on; without one it is a SQL
/// file for the app's own migration tool. Nothing runs it: the app applies it through its own
/// workflow, never a second runner.
/// </summary>
internal sealed partial class OpenReceiveScaffold(string projectDirectory, Assembly? appAssembly, DateTimeOffset now, SqlDialect? configuredDialect)
{
    public const string HostFile = "OpenReceiveHost.cs";
    public const string MigrationName = "AddOpenReceiveTables";

    private const string DbContextType = "Microsoft.EntityFrameworkCore.DbContext";
    private const string MigrationAttributeType = "Microsoft.EntityFrameworkCore.Migrations.MigrationAttribute";
    private const string DbContextAttributeType = "Microsoft.EntityFrameworkCore.Infrastructure.DbContextAttribute";

    private static readonly string[] SkippedDirectories = { "bin", "obj", "bin-docker", "obj-docker", "node_modules", ".git" };

    public IReadOnlyList<string> Install(string? namespaceOption, string? contextOption, string? dialectOption, bool sqlFile, bool force)
    {
        var lines = new List<string>();
        var project = ProjectFile();
        var projectText = project is null ? "" : File.ReadAllText(project);
        var rootNamespace = namespaceOption?.Trim().Trim('.') ?? RootNamespace(project, projectText);
        var dialect = dialectOption is not null ? SqlDialects.Parse(dialectOption) : configuredDialect ?? DialectFromProject(projectText);

        Write(lines, HostFile, RenderHost(rootNamespace), force);

        var context = sqlFile ? null : PickContext(contextOption);
        string apply;
        if (context is not null)
        {
            var existing = ExistingMigration();
            if (existing is not null)
            {
                lines.Add($"  {existing} exists");
            }
            else
            {
                var (directory, migrationNamespace) = MigrationsHome(context, rootNamespace);
                var id = $"{now.UtcDateTime.ToString("yyyyMMddHHmmss", CultureInfo.InvariantCulture)}_{MigrationName}";
                Write(lines, Path.Combine(directory, id + ".cs"), RenderEfMigration(migrationNamespace, context.FullName!.Replace('+', '.'), id), force: false);
            }
            apply = "dotnet ef database update                — applies the migration: openreceive_payments and openreceive_meta in your database";
        }
        else
        {
            var chosen = dialect ?? throw new ConfigurationException(
                "install cannot tell which database this app uses: pass --dialect pgsql, mysql, sqlite or sqlserver (or register AddOpenReceive with options.UseConnection first).");
            var file = $"openreceive-tables.{chosen.Name()}.sql";
            Write(lines, file, RenderSql(chosen), force);
            apply = $"Run {file} through your migration tool    — or call PaymentsSchema.MigrateAsync(database) from your own setup step";
        }

        var (driverUsing, driverConnection) = dialect switch
        {
            SqlDialect.Postgres => ("using Npgsql;", "new NpgsqlConnection(connectionString)"),
            SqlDialect.MySql => ("using MySqlConnector;", "new MySqlConnection(connectionString)"),
            SqlDialect.Sqlite => ("using Microsoft.Data.Sqlite;", "new SqliteConnection(connectionString)"),
            SqlDialect.SqlServer => ("using Microsoft.Data.SqlClient;", "new SqlConnection(connectionString)"),
            _ => ("", "/* a new connection of your database driver */"),
        };
        lines.Add("");
        lines.Add("OpenReceive is scaffolded. Next:");
        lines.Add("  1. Program.cs: register the host, mount the routes, and route the commands:");
        if (driverUsing.Length > 0) lines.Add($"       {driverUsing}");
        lines.Add("       using OpenReceive.AspNetCore;");
        lines.Add($"       builder.Services.AddOpenReceive<{rootNamespace}.OpenReceiveHost>(options =>");
        lines.Add($"           options.UseConnection(_ => {driverConnection}));");
        lines.Add("       // after builder.Build():");
        lines.Add("       app.MapOpenReceive(\"/openreceive\");");
        lines.Add("       if (await app.TryRunOpenReceiveCommandAsync(args)) return;");
        lines.Add($"  2. {apply}");
        lines.Add("  3. NWC_URI=<receive-only NWC code> in user-secrets or the environment — https://openreceive.org/get_a_nwc_code_to_receive_payments");
        lines.Add("  4. Fill in OpenReceiveHost.cs           — AuthorizeAsync, AmountForAsync, OnPaidAsync against YOUR order model");
        lines.Add("  5. Render <openreceive-checkout reference=\"@order.Id\"> — https://openreceive.org/guides/quickstart-aspnetcore.md");
        lines.Add("  dotnet run -- openreceive doctor reports every step as set/unset, and never prints a secret.");
        return lines;
    }

    // ----- what the project is -----

    private string? ProjectFile()
    {
        var projects = Directory.Exists(projectDirectory) ? Directory.GetFiles(projectDirectory, "*.csproj") : Array.Empty<string>();
        return projects.Length == 1 ? projects[0] : null;
    }

    private string RootNamespace(string? project, string projectText)
    {
        if (RootNamespaceElement().Match(projectText) is { Success: true } match) return match.Groups[1].Value.Trim();
        var name = project is not null ? Path.GetFileNameWithoutExtension(project) : appAssembly?.GetName().Name ?? "App";
        // MSBuild's default RootNamespace: the project name with every non-identifier character as '_'.
        var parts = name.Split('.').Select(part =>
        {
            var cleaned = NonIdentifier().Replace(part, "_");
            return cleaned.Length == 0 || char.IsDigit(cleaned[0]) ? "_" + cleaned : cleaned;
        });
        return string.Join('.', parts);
    }

    /// <summary>The one database driver the project references, when it references exactly one.</summary>
    internal static SqlDialect? DialectFromProject(string projectText)
    {
        var found = new HashSet<SqlDialect>();
        foreach (Match reference in PackageReference().Matches(projectText))
        {
            var package = reference.Groups[1].Value;
            if (package.StartsWith("Npgsql", StringComparison.OrdinalIgnoreCase)) found.Add(SqlDialect.Postgres);
            else if (package.StartsWith("MySqlConnector", StringComparison.OrdinalIgnoreCase) || package.StartsWith("MySql.", StringComparison.OrdinalIgnoreCase) || package.StartsWith("Pomelo.EntityFrameworkCore.MySql", StringComparison.OrdinalIgnoreCase)) found.Add(SqlDialect.MySql);
            else if (package.Contains("Sqlite", StringComparison.OrdinalIgnoreCase) || package.Contains("SQLite", StringComparison.Ordinal)) found.Add(SqlDialect.Sqlite);
            else if (package.Contains("SqlClient", StringComparison.OrdinalIgnoreCase) || package.Equals("Microsoft.EntityFrameworkCore.SqlServer", StringComparison.OrdinalIgnoreCase)) found.Add(SqlDialect.SqlServer);
        }
        return found.Count == 1 ? found.Single() : null;
    }

    /// <summary>The app's DbContext types, found by base type name: this package does not reference EF Core.</summary>
    internal static IReadOnlyList<Type> DbContextTypes(Assembly? assembly)
    {
        if (assembly is null) return Array.Empty<Type>();
        Type?[] types;
        try
        {
            types = assembly.GetTypes();
        }
        catch (ReflectionTypeLoadException e)
        {
            types = e.Types;
        }
        return types.OfType<Type>()
            .Where(type => type is { IsClass: true, IsAbstract: false, IsGenericTypeDefinition: false } && Inherits(type, DbContextType))
            .OrderBy(type => type.FullName, StringComparer.Ordinal)
            .ToList();
    }

    private static bool Inherits(Type type, string baseName)
    {
        for (var current = type.BaseType; current is not null; current = current.BaseType)
        {
            if (current.FullName == baseName) return true;
        }
        return false;
    }

    private Type? PickContext(string? contextOption)
    {
        var contexts = DbContextTypes(appAssembly);
        if (contextOption is not null)
        {
            return contexts.FirstOrDefault(type => type.Name == contextOption || type.FullName == contextOption)
                ?? throw new ConfigurationException($"install found no DbContext named {contextOption} in {appAssembly?.GetName().Name ?? "the app"}"
                    + (contexts.Count == 0 ? "." : $"; it has {string.Join(", ", contexts.Select(c => c.Name))}."));
        }
        return contexts.Count switch
        {
            0 => null,
            1 => contexts[0],
            _ => throw new ConfigurationException($"install found {contexts.Count} DbContexts ({string.Join(", ", contexts.Select(c => c.Name))}): pass --context <name> for the one whose database holds your orders."),
        };
    }

    /// <summary>A migration of ours already in the project, as a relative path.</summary>
    private string? ExistingMigration()
    {
        foreach (var file in SourceFiles())
        {
            if (File.ReadAllText(file).Contains($"class {MigrationName} ", StringComparison.Ordinal)) return Relative(file);
        }
        return null;
    }

    /// <summary>The context's migrations folder and namespace: next to its model snapshot, or Migrations/ by EF's default.</summary>
    private (string Directory, string Namespace) MigrationsHome(Type context, string rootNamespace)
    {
        var migrationNamespace = MigrationsOf(context).Select(type => type.Namespace).FirstOrDefault(ns => ns is not null);
        foreach (var file in SourceFiles().Where(f => f.EndsWith("ModelSnapshot.cs", StringComparison.Ordinal)))
        {
            var text = File.ReadAllText(file);
            if (!text.Contains($"typeof({context.Name})", StringComparison.Ordinal) && !text.Contains($"typeof({context.FullName})", StringComparison.Ordinal)) continue;
            var ns = NamespaceDeclaration().Match(text) is { Success: true } match ? match.Groups[1].Value : migrationNamespace;
            return (Relative(Path.GetDirectoryName(file)!), ns ?? $"{rootNamespace}.Migrations");
        }
        return ("Migrations", migrationNamespace ?? $"{rootNamespace}.Migrations");
    }

    private IEnumerable<Type> MigrationsOf(Type context)
    {
        if (appAssembly is null) yield break;
        Type?[] types;
        try
        {
            types = appAssembly.GetTypes();
        }
        catch (ReflectionTypeLoadException e)
        {
            types = e.Types;
        }
        foreach (var type in types.OfType<Type>())
        {
            var attributes = type.GetCustomAttributesData();
            if (!attributes.Any(a => a.AttributeType.FullName == MigrationAttributeType)) continue;
            var owner = attributes.FirstOrDefault(a => a.AttributeType.FullName == DbContextAttributeType)?.ConstructorArguments.FirstOrDefault().Value as Type;
            if (owner == context) yield return type;
        }
    }

    private IEnumerable<string> SourceFiles()
    {
        if (!Directory.Exists(projectDirectory)) yield break;
        var pending = new Stack<string>();
        pending.Push(projectDirectory);
        while (pending.Count > 0)
        {
            var directory = pending.Pop();
            foreach (var file in Directory.GetFiles(directory, "*.cs")) yield return file;
            foreach (var child in Directory.GetDirectories(directory))
            {
                if (!SkippedDirectories.Contains(Path.GetFileName(child), StringComparer.OrdinalIgnoreCase)) pending.Push(child);
            }
        }
    }

    private string Relative(string path) => Path.GetRelativePath(projectDirectory, path).Replace('\\', '/');

    private void Write(List<string> lines, string relative, string contents, bool force)
    {
        var path = Path.Combine(projectDirectory, relative);
        var shown = relative.Replace('\\', '/');
        if (File.Exists(path) && !force)
        {
            lines.Add($"  {shown} exists (pass --force to overwrite)");
            return;
        }
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllText(path, contents);
        lines.Add($"  {shown} written");
    }

    // ----- what install writes -----

    /// <summary>The host class: the three hooks, the two placeholders marked, the fulfillment note.</summary>
    internal static string RenderHost(string rootNamespace)
    {
        var note = string.Join("\n", FulfillmentNote.Template
            .Select(line => line.Replace("{{table}}", PaymentsSchema.DefaultTable, StringComparison.Ordinal))
            .Select(line => line.Length == 0 ? "    //" : "    // " + line));
        return HostTemplate.Replace("{{namespace}}", rootNamespace, StringComparison.Ordinal).Replace("{{fulfillment_note}}", note, StringComparison.Ordinal);
    }

    /// <summary>An EF Core migration for the two tables, in the DDL of whichever provider applies it.</summary>
    internal static string RenderEfMigration(string migrationNamespace, string contextFullName, string id) =>
        EfMigrationTemplate
            .Replace("{{namespace}}", migrationNamespace, StringComparison.Ordinal)
            .Replace("{{context}}", "global::" + contextFullName, StringComparison.Ordinal)
            .Replace("{{id}}", id, StringComparison.Ordinal)
            .Replace("{{class}}", MigrationName, StringComparison.Ordinal);

    /// <summary>The two tables as a SQL script for the dialect; every statement is idempotent.</summary>
    internal static string RenderSql(SqlDialect dialect)
    {
        var builder = new StringBuilder();
        builder.Append("-- OpenReceive's two tables, openreceive_payments and openreceive_meta, for ").Append(dialect.Name()).Append(".\n");
        builder.Append("-- Generated by `dotnet run -- openreceive install` from PaymentsSchema.Statements(SqlDialect.").Append(dialect).Append(").\n");
        builder.Append("-- Every statement is idempotent. Run it through your own migration tool; the engine owns\n");
        builder.Append("-- these tables' locking, write-once settlement and reconciliation. Do not model them.\n");
        foreach (var statement in PaymentsSchema.Statements(dialect))
        {
            builder.Append('\n').Append(statement).Append(";\n");
            if (dialect == SqlDialect.SqlServer) builder.Append("GO\n");
        }
        return builder.ToString();
    }

    [GeneratedRegex(@"<RootNamespace>\s*([^<]+?)\s*</RootNamespace>")]
    private static partial Regex RootNamespaceElement();

    [GeneratedRegex(@"<PackageReference\s+Include\s*=\s*""([^""]+)""", RegexOptions.IgnoreCase)]
    private static partial Regex PackageReference();

    [GeneratedRegex(@"[^A-Za-z0-9_]")]
    private static partial Regex NonIdentifier();

    [GeneratedRegex(@"^\s*namespace\s+([A-Za-z_][A-Za-z0-9_.]*)", RegexOptions.Multiline)]
    private static partial Regex NamespaceDeclaration();

    private const string HostTemplate = """
        // Generated by `dotnet run -- openreceive install`.
        #nullable enable

        using System.Threading;
        using System.Threading.Tasks;
        using Microsoft.Extensions.Logging;
        using OpenReceive;

        namespace {{namespace}};

        /// <summary>
        /// THE THREE METHODS BELOW ARE THE ONLY BRIDGE between OpenReceive and this application's
        /// data. OpenReceive never sees your orders, your users or your prices; it asks this class.
        /// </summary>
        /// <remarks>
        /// AddOpenReceive&lt;OpenReceiveHost&gt;() registers it as a scoped service, so its
        /// constructor may take your DbContext and repositories. `Order` in the examples is YOUR
        /// entity; it could be named anything.
        ///
        /// Two of the three are still the generated PLACEHOLDERS, marked by IPlaceholderAuthorize
        /// and IPlaceholderOnPaid. The engine warns at start, and `dotnet run -- openreceive doctor`
        /// reports them, until both methods are replaced and both markers deleted: the allow-all
        /// AuthorizeAsync lets anyone holding an order id mint invoices, poll and request refunds
        /// for it; the logging-only OnPaidAsync records the order as settled without fulfilling
        /// anything.
        /// </remarks>
        public sealed class OpenReceiveHost(ILogger<OpenReceiveHost> logger) : IOpenReceiveHost, IPlaceholderAuthorize, IPlaceholderOnPaid
        {
            // THE HOST AUTHORIZES EVERY REQUEST; OpenReceive mints no tokens.
            //
            // Runs before every checkout/payment/swap route. `context` carries:
            //   context.Action      — "checkout.prepare", "checkout.create", "payment.check",
            //                         "swap.quote", "swap.create", "swap.read" or "swap.refund"
            //   context.Request     — the HttpContext: User, cookies and headers, as in a
            //                         controller
            //   context.Reference   — copied from the payer's JSON body. It NAMES an order; it
            //                         does not prove this caller owns it. Always a validated
            //                         non-empty string (≤200 chars).
            //   context.PaymentHash — null except on payment.check / swap.read / swap.refund.
            // Return true to allow, false for a 403.
            //
            // PLACEHOLDER: this allows everyone. Replace it with this app's real ownership
            // check, the same one your order page already makes, and delete
            // IPlaceholderAuthorize above:
            //
            //   public async Task<bool> AuthorizeAsync(AuthorizeContext context, CancellationToken cancellationToken)
            //   {
            //       if (context.Request is not HttpContext http) return false;
            //       var userId = http.User.FindFirstValue(ClaimTypes.NameIdentifier);
            //       return userId is not null
            //           && await db.Orders.AnyAsync(o => o.Id == context.Reference && o.CustomerId == userId, cancellationToken);
            //   }
            public Task<bool> AuthorizeAsync(AuthorizeContext context, CancellationToken cancellationToken) =>
                Task.FromResult(true);

            // The price for a reference — the string your checkout passes, typically your order
            // id — read from YOUR OWN ROW. Payer input never carries an amount. Return
            // OpenReceivePrice.Of("USD", "12.00", "2 items") or OpenReceivePrice.OfSats(1200),
            // or null when there is nothing to pay for (a 404).
            //
            // The value is a decimal STRING, never a double. The description is what the payer
            // is BUYING, in your own words: the one line the checkout renders above the amount.
            //
            // TODO(price): look the reference up in your own data, e.g.
            //
            //   var order = await db.Orders.FirstOrDefaultAsync(o => o.Id == reference && o.State == "awaiting_payment", cancellationToken);
            //   return order is null ? null : OpenReceivePrice.Of(
            //       "USD", order.Total.ToString("0.00", CultureInfo.InvariantCulture), $"{order.ItemCount} items");
            public Task<OpenReceivePrice?> AmountForAsync(string reference, CancellationToken cancellationToken) =>
                Task.FromResult<OpenReceivePrice?>(null);

            // Runs INSIDE the settlement transaction, only for the order's first settled
            // attempt. `settlement` carries Reference, PaymentHash, PaidAt (unix seconds),
            // Details and Session: the engine's open connection and transaction.
            //
        {{fulfillment_note}}
            //
            // TODO(fulfillment): replace the placeholder below with your real fulfillment,
            // written as the guarded transition, and delete IPlaceholderOnPaid above. Through
            // the settlement's own session:
            //
            //   var claimed = await settlement.Session!.ExecuteAsync(
            //       "UPDATE orders SET state = 'paid', paid_at = ? WHERE id = ? AND state = 'awaiting_payment'",
            //       new object?[] { settlement.PaidAt, settlement.Reference },
            //       cancellationToken);
            //   if (claimed == 0) return; // someone else already fulfilled it
            //
            // Or through your DbContext, once it has joined the same transaction (EF Core: the
            // session's connection, then its transaction):
            //
            //   db.Database.SetDbConnection(settlement.Session!.Connection);
            //   await db.Database.UseTransactionAsync(settlement.Session.Transaction, cancellationToken);
            //   var claimed = await db.Orders
            //       .Where(o => o.Id == settlement.Reference && o.State == "awaiting_payment")
            //       .ExecuteUpdateAsync(o => o.SetProperty(x => x.State, "paid"), cancellationToken);
            //   if (claimed == 0) return;
            //   // SaveChangesAsync from here commits with the payment record, too.
            //
            // DATABASE WRITES ONLY in here, and no transaction of your own: the engine already
            // holds one. An email or webhook sent from this method survives a rollback.
            // Implement OpenReceive.IAfterPaid (AfterPaidAsync) for the after-COMMIT side
            // effects: a mail, a message on your bus.
            public Task OnPaidAsync(PaymentSettlement settlement, CancellationToken cancellationToken)
            {
                logger.LogWarning("[openreceive] order {Reference} is paid, but OnPaidAsync is still the generated placeholder: nothing was fulfilled.", settlement.Reference);
                return Task.CompletedTask;
            }
        }

        """;

    private const string EfMigrationTemplate = """
        // Generated by `dotnet run -- openreceive install`: OpenReceive's two tables,
        // openreceive_payments and openreceive_meta, in this app's own database.
        // `dotnet ef database update` applies it like any of your migrations; there is no
        // second runner. The DDL follows the provider that applies it (PostgreSQL, MySQL,
        // SQLite or SQL Server), and every statement is idempotent. There is no entity for
        // these tables and the model snapshot does not change: EF Core never diffs them.
        using Microsoft.EntityFrameworkCore.Infrastructure;
        using Microsoft.EntityFrameworkCore.Migrations;
        using OpenReceive.Storage;

        #nullable disable

        namespace {{namespace}};

        [DbContext(typeof({{context}}))]
        [Migration("{{id}}")]
        public partial class {{class}} : Migration
        {
            protected override void Up(MigrationBuilder migrationBuilder)
            {
                foreach (var sql in PaymentsSchema.Statements(SqlDialects.FromEfCoreProvider(migrationBuilder.ActiveProvider)))
                {
                    migrationBuilder.Sql(sql);
                }
            }

            protected override void Down(MigrationBuilder migrationBuilder)
            {
                foreach (var sql in PaymentsSchema.DropStatements(SqlDialects.FromEfCoreProvider(migrationBuilder.ActiveProvider)))
                {
                    migrationBuilder.Sql(sql);
                }
            }
        }

        """;
}
