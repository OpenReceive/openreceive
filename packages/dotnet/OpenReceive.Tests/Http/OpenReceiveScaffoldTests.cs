using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using Microsoft.Extensions.DependencyInjection;
using OpenReceive.AspNetCore;
using OpenReceive.Storage;

namespace OpenReceive.Tests.Scaffold
{
    /// <summary>The DbContext the checked-in scaffold migration belongs to: an app's context with no OpenReceive entity.</summary>
    public sealed class ScaffoldShopContext(DbContextOptions<ScaffoldShopContext> options) : DbContext(options);
}

namespace OpenReceive.Tests.Http
{
    /// <summary>
    /// <c>openreceive install</c>. Scaffold/Generated holds what it renders for this test
    /// project, checked in and COMPILED here: the host class is the one the doctor's placeholder
    /// test runs, and the EF Core migration is applied on every database. A change to the
    /// templates fails <see cref="TheCheckedInScaffoldIsWhatInstallRenders"/>; rerun it with
    /// OPENRECEIVE_UPDATE_SCAFFOLD=1 to rewrite the files.
    /// </summary>
    public sealed class OpenReceiveScaffoldTests
    {
        private const string Namespace = "OpenReceive.Tests.Scaffold";
        private const string MigrationId = "20260101000000_AddOpenReceiveTables";
        private static readonly DateTimeOffset Stamp = new(2026, 1, 1, 0, 0, 0, TimeSpan.Zero);

        private static string GeneratedDirectory => Path.Combine(TestVectors.Root, "packages", "dotnet", "OpenReceive.Tests", "Scaffold", "Generated");

        private static (string File, string Contents)[] Expected() => new[]
        {
            (Path.Combine(GeneratedDirectory, OpenReceiveScaffold.HostFile), OpenReceiveScaffold.RenderHost(Namespace)),
            (Path.Combine(GeneratedDirectory, MigrationId + ".cs"), OpenReceiveScaffold.RenderEfMigration(Namespace, typeof(Scaffold.ScaffoldShopContext).FullName!, MigrationId)),
        };

        [Fact]
        public void TheCheckedInScaffoldIsWhatInstallRenders()
        {
            var update = Environment.GetEnvironmentVariable("OPENRECEIVE_UPDATE_SCAFFOLD") == "1";
            foreach (var (file, contents) in Expected())
            {
                if (update) File.WriteAllText(file, contents);
                Assert.Equal(contents, File.ReadAllText(file));
            }
        }

        private static (int Code, string Out, string Err, string Project) Install(string project, System.Reflection.Assembly? assembly, params string[] args)
        {
            var stdout = new StringWriter();
            var stderr = new StringWriter();
            var services = new ServiceCollection().BuildServiceProvider();
            var commands = new OpenReceiveCommands(services, stdout, stderr) { ProjectDirectory = project, AppAssembly = assembly, Now = () => Stamp };
            var code = commands.RunAsync(new[] { "install" }.Concat(args).ToArray()).GetAwaiter().GetResult();
            return (code, stdout.ToString(), stderr.ToString(), project);
        }

        private static string NewProject(string csproj)
        {
            var directory = Directory.CreateTempSubdirectory("openreceive-install-").FullName;
            File.WriteAllText(Path.Combine(directory, "Shop.Web.csproj"), csproj);
            return directory;
        }

        [Fact]
        public void WithoutADbContextInstallWritesTheHostAndASqlFile()
        {
            var project = NewProject("""
                <Project Sdk="Microsoft.NET.Sdk.Web">
                  <ItemGroup>
                    <PackageReference Include="Npgsql" Version="10.0.4" />
                  </ItemGroup>
                </Project>
                """);
            try
            {
                var noContexts = typeof(OpenReceiveCommands).Assembly;
                var (code, output, error, _) = Install(project, noContexts);
                Assert.Equal("", error);
                Assert.Equal(0, code);
                // The default RootNamespace of Shop.Web.csproj.
                Assert.Equal(OpenReceiveScaffold.RenderHost("Shop.Web"), File.ReadAllText(Path.Combine(project, "OpenReceiveHost.cs")));
                Assert.Equal(OpenReceiveScaffold.RenderSql(SqlDialect.Postgres), File.ReadAllText(Path.Combine(project, "openreceive-tables.pgsql.sql")));
                Assert.Contains("  OpenReceiveHost.cs written", output);
                Assert.Contains("  openreceive-tables.pgsql.sql written", output);
                Assert.Contains("builder.Services.AddOpenReceive<Shop.Web.OpenReceiveHost>(options =>", output);
                Assert.Contains("options.UseConnection(_ => new NpgsqlConnection(connectionString)));", output);
                Assert.Contains("if (await app.TryRunOpenReceiveCommandAsync(args)) return;", output);
                foreach (var statement in PaymentsSchema.Statements(SqlDialect.Postgres)) Assert.Contains(statement, File.ReadAllText(Path.Combine(project, "openreceive-tables.pgsql.sql")));

                // A second run keeps the host the developer is editing; --force rewrites it.
                File.WriteAllText(Path.Combine(project, "OpenReceiveHost.cs"), "// mine");
                (code, output, _, _) = Install(project, noContexts, "--namespace", "Shop");
                Assert.Equal(0, code);
                Assert.Contains("  OpenReceiveHost.cs exists (pass --force to overwrite)", output);
                Assert.Equal("// mine", File.ReadAllText(Path.Combine(project, "OpenReceiveHost.cs")));
                (code, _, _, _) = Install(project, noContexts, "--namespace", "Shop", "--force", "--dialect", "sqlserver");
                Assert.Equal(0, code);
                Assert.Equal(OpenReceiveScaffold.RenderHost("Shop"), File.ReadAllText(Path.Combine(project, "OpenReceiveHost.cs")));
                Assert.Contains("\nGO\n", File.ReadAllText(Path.Combine(project, "openreceive-tables.sqlserver.sql")));
            }
            finally
            {
                Directory.Delete(project, recursive: true);
            }
        }

        [Fact]
        public void InstallAsksForTheDialectItCannotTell()
        {
            var project = NewProject("<Project Sdk=\"Microsoft.NET.Sdk.Web\"></Project>");
            try
            {
                var (code, _, error, _) = Install(project, typeof(OpenReceiveCommands).Assembly);
                Assert.Equal(1, code);
                Assert.Contains("pass --dialect pgsql, mysql, sqlite or sqlserver", error);
            }
            finally
            {
                Directory.Delete(project, recursive: true);
            }
        }

        [Fact]
        public void WithADbContextInstallWritesAnEfCoreMigration()
        {
            var project = NewProject("""
                <Project Sdk="Microsoft.NET.Sdk.Web">
                  <PropertyGroup><RootNamespace>Shop</RootNamespace></PropertyGroup>
                </Project>
                """);
            try
            {
                // This test assembly has two contexts: install asks which one.
                var assembly = typeof(OpenReceiveScaffoldTests).Assembly;
                var (code, _, error, _) = Install(project, assembly);
                Assert.Equal(1, code);
                Assert.Contains("pass --context <name>", error);

                (code, var output, error, _) = Install(project, assembly, "--context", nameof(Scaffold.ScaffoldShopContext));
                Assert.Equal("", error);
                Assert.Equal(0, code);
                // The context's own migrations namespace (from the checked-in migration), under Migrations/.
                var migration = Path.Combine(project, "Migrations", MigrationId + ".cs");
                Assert.Equal(OpenReceiveScaffold.RenderEfMigration(Namespace, typeof(Scaffold.ScaffoldShopContext).FullName!, MigrationId), File.ReadAllText(migration));
                Assert.Contains($"  Migrations/{MigrationId}.cs written", output);
                Assert.Contains("dotnet ef database update", output);
                Assert.False(File.Exists(Path.Combine(project, "openreceive-tables.sqlite.sql")));

                // Once is enough: the next install finds it.
                (code, output, _, _) = Install(project, assembly, "--context", nameof(Scaffold.ScaffoldShopContext));
                Assert.Equal(0, code);
                Assert.Contains($"  Migrations/{MigrationId}.cs exists", output);
                Assert.Single(Directory.GetFiles(Path.Combine(project, "Migrations")));

                (code, _, error, _) = Install(project, assembly, "--context", "NoSuchContext");
                Assert.Equal(1, code);
                Assert.Contains("no DbContext named NoSuchContext", error);
            }
            finally
            {
                Directory.Delete(project, recursive: true);
            }
        }

        [Theory]
        [MemberData(nameof(EfTestDatabase.Dialects), MemberType = typeof(EfTestDatabase))]
        public async Task TheScaffoldedMigrationAppliesAndRevertsOnEveryProvider(string dialect)
        {
            await using var database = await EfTestDatabase.CreateAsync(dialect);
            var options = new DbContextOptionsBuilder<Scaffold.ScaffoldShopContext>();
            database.Configure(options);
            // This context has no model snapshot (a real app's has one, unchanged by this migration).
            options.ConfigureWarnings(w => w.Ignore(RelationalEventId.PendingModelChangesWarning));
            await using (var context = new Scaffold.ScaffoldShopContext(options.Options))
            {
                await context.Database.MigrateAsync();
                Assert.Contains(MigrationId, await context.Database.GetAppliedMigrationsAsync());
            }
            var engine = new OpenReceiveDatabase(database.Connect);
            var repository = new SqlPaymentRepository(engine);
            await repository.CommitAttemptAsync("order-1", TestDb.Hash("order-1"), TestDb.Checkout("order-1", TestDb.Hash("order-1")));
            Assert.Equal("pending", (await repository.FindByPaymentHashAsync(TestDb.Hash("order-1")))!.Status);
            await using (var context = new Scaffold.ScaffoldShopContext(options.Options))
            {
                await context.Database.MigrateAsync("0");
                Assert.Empty(await context.Database.GetAppliedMigrationsAsync());
            }
            await Assert.ThrowsAnyAsync<System.Data.Common.DbException>(() => repository.FindByPaymentHashAsync(TestDb.Hash("order-1")));
        }

        [Fact]
        public void TheProjectsDriverNamesTheDialect()
        {
            Assert.Equal(SqlDialect.Postgres, OpenReceiveScaffold.DialectFromProject("<PackageReference Include=\"Npgsql.EntityFrameworkCore.PostgreSQL\" Version=\"10.0.4\" />"));
            Assert.Equal(SqlDialect.MySql, OpenReceiveScaffold.DialectFromProject("<PackageReference Include=\"Pomelo.EntityFrameworkCore.MySql\" />"));
            Assert.Equal(SqlDialect.Sqlite, OpenReceiveScaffold.DialectFromProject("<PackageReference Include=\"Microsoft.Data.Sqlite\" />"));
            Assert.Equal(SqlDialect.SqlServer, OpenReceiveScaffold.DialectFromProject("<PackageReference Include=\"Microsoft.EntityFrameworkCore.SqlServer\" />"));
            // Two drivers (tests on SQLite, production on PostgreSQL): install asks.
            Assert.Null(OpenReceiveScaffold.DialectFromProject("<PackageReference Include=\"Npgsql\" /><PackageReference Include=\"Microsoft.Data.Sqlite\" />"));
        }
    }
}
