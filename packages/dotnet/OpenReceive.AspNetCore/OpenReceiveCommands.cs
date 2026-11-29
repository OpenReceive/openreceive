using System.Reflection;
using System.Runtime.InteropServices;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using OpenReceive.Server;

namespace OpenReceive.AspNetCore;

public static class OpenReceiveCommandExtensions
{
    /// <summary>
    /// Runs an OpenReceive command when <paramref name="args"/> start with <c>openreceive</c>,
    /// and returns true so Program.cs returns instead of serving:
    /// <code>
    /// app.MapOpenReceive("/openreceive");
    /// if (await app.TryRunOpenReceiveCommandAsync(args)) return;
    /// app.Run();
    /// </code>
    /// Then <c>dotnet run -- openreceive doctor</c> (or <c>dotnet App.dll openreceive doctor</c>
    /// in a container) runs one: <c>doctor</c>, <c>reconcile</c>, <c>notifications</c>,
    /// <c>install</c>, <c>skills</c> or <c>help</c>. Call it after <c>MapOpenReceive</c> so the
    /// doctor sees the real mount. The host is never started, so no web server binds a port. The
    /// process exit code is set (0 ok, 1 a failed check or error, 2 a usage mistake). Any other
    /// arguments return false at once.
    /// </summary>
    public static async Task<bool> TryRunOpenReceiveCommandAsync(this IHost host, string[] args, CancellationToken cancellationToken = default)
    {
        if (!OpenReceiveCommands.IsCommand(args)) return false;
        var commands = new OpenReceiveCommands(host.Services, Console.Out, Console.Error);
        Environment.ExitCode = await commands.RunAsync(args.Skip(1).ToArray(), cancellationToken).ConfigureAwait(false);
        return true;
    }
}

/// <summary>The <c>openreceive</c> commands, over the application's own service provider.</summary>
internal sealed class OpenReceiveCommands(IServiceProvider services, TextWriter stdout, TextWriter stderr)
{
    public const string Name = "openreceive";

    private const string Run = "dotnet run -- openreceive";

    public const string Usage = """
        Usage: dotnet run -- openreceive <command> [options]
               (dotnet <App>.dll openreceive <command> in a published app or container)

        Commands:
          doctor          Every code as set or unset (never its value), the host class and
                          its placeholder hooks, the real route mount, the engine's tables,
                          and the receive-only wallet preflight. Exits 1 on a failed check.
                          --no-wallet skips the wallet preflight (no network).
          reconcile       One gated reconciliation pass over pending attempts (a cron job).
          notifications   The optional long-running worker: an NWC-02 payment_received
                          listener plus a periodic pass. One per deployment; stop it with
                          Ctrl+C or SIGTERM.
          install         Write OpenReceiveHost.cs (the three hooks, with the generated
                          placeholders) and the migration for the engine's two tables: an
                          EF Core migration when the app has a DbContext, a SQL file
                          otherwise. Prints the Program.cs lines to add.
                          --namespace <ns>    the host's namespace (default: RootNamespace)
                          --context <name>    the DbContext the migration belongs to
                          --dialect <name>    pgsql | mysql | sqlite | sqlserver (SQL file)
                          --sql               write the SQL file even with a DbContext
                          --force             overwrite OpenReceiveHost.cs
          skills          Copy the bundled agent skills into .agents/skills.
                          --dir <path> picks another directory (e.g. .claude/skills).
          help            This text.
        """;

    private static readonly IReadOnlyDictionary<string, (string[] Flags, string[] Values)> Options =
        new Dictionary<string, (string[], string[])>(StringComparer.Ordinal)
        {
            ["doctor"] = (new[] { "no-wallet" }, Array.Empty<string>()),
            ["reconcile"] = (Array.Empty<string>(), Array.Empty<string>()),
            ["notifications"] = (Array.Empty<string>(), Array.Empty<string>()),
            ["install"] = (new[] { "force", "sql" }, new[] { "namespace", "context", "dialect" }),
            ["skills"] = (Array.Empty<string>(), new[] { "dir" }),
        };

    /// <summary>The entry assembly whose DbContext types install looks for; tests pass their own.</summary>
    public Assembly? AppAssembly { get; init; } = Assembly.GetEntryAssembly();

    /// <summary>Where install writes; the app's content root by default.</summary>
    public string? ProjectDirectory { get; init; }

    /// <summary>Where skills writes and the doctor looks for installed skills; the working directory by default.</summary>
    public string? WorkingDirectory { get; init; }

    /// <summary>The UTC clock install stamps an EF Core migration id with.</summary>
    public Func<DateTimeOffset> Now { get; init; } = () => DateTimeOffset.UtcNow;

    public static bool IsCommand(IReadOnlyList<string> args) => args.Count > 0 && args[0] == Name;

    /// <summary>Runs one command (the arguments after <c>openreceive</c>) and returns its exit code.</summary>
    public async Task<int> RunAsync(IReadOnlyList<string> args, CancellationToken cancellationToken = default)
    {
        var command = args.Count == 0 ? "help" : args[0];
        if (command is "help" or "--help" or "-h")
        {
            await stdout.WriteLineAsync(Usage).ConfigureAwait(false);
            return 0;
        }
        if (!Options.TryGetValue(command, out var spec))
        {
            await stderr.WriteLineAsync($"Unknown OpenReceive command: {command}\n\n{Usage}").ConfigureAwait(false);
            return 2;
        }
        if (ParseOptions(args.Skip(1).ToArray(), spec.Flags, spec.Values) is not { } options)
        {
            await stderr.WriteLineAsync($"openreceive {command}: unknown or incomplete option in `{string.Join(' ', args.Skip(1))}`\n\n{Usage}").ConfigureAwait(false);
            return 2;
        }
        try
        {
            return command switch
            {
                "doctor" => await DoctorAsync(options.ContainsKey("no-wallet"), cancellationToken).ConfigureAwait(false),
                "reconcile" => await ReconcileAsync(cancellationToken).ConfigureAwait(false),
                "notifications" => await NotificationsAsync(cancellationToken).ConfigureAwait(false),
                "install" => await InstallAsync(options).ConfigureAwait(false),
                _ => await SkillsAsync(options.GetValueOrDefault("dir") ?? ".agents/skills").ConfigureAwait(false),
            };
        }
        catch (Exception e) when (e is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
        {
            await stderr.WriteLineAsync($"openreceive {command}: {Reconciler.SanitizeFailureMessage(e)}").ConfigureAwait(false);
            return 1;
        }
    }

    /// <summary><c>--name value</c>, <c>--name=value</c> and bare flags; null on anything else.</summary>
    internal static Dictionary<string, string?>? ParseOptions(IReadOnlyList<string> args, string[] flags, string[] values)
    {
        var parsed = new Dictionary<string, string?>(StringComparer.Ordinal);
        for (var i = 0; i < args.Count; i++)
        {
            var arg = args[i];
            if (!arg.StartsWith("--", StringComparison.Ordinal)) return null;
            var name = arg[2..];
            string? value = null;
            var equals = name.IndexOf('=', StringComparison.Ordinal);
            if (equals >= 0)
            {
                value = name[(equals + 1)..];
                name = name[..equals];
            }
            if (flags.Contains(name) && value is null)
            {
                parsed[name] = null;
            }
            else if (values.Contains(name))
            {
                if (value is null)
                {
                    if (i + 1 >= args.Count) return null;
                    value = args[++i];
                }
                if (value.Length == 0) return null;
                parsed[name] = value;
            }
            else
            {
                return null;
            }
        }
        return parsed;
    }

    // ----- doctor -----

    private async Task<int> DoctorAsync(bool skipWallet, CancellationToken cancellationToken)
    {
        var runtime = services.GetService<OpenReceiveRuntime>();
        var cwd = WorkingDirectory ?? Directory.GetCurrentDirectory();
        IReadOnlyList<string> lines;
        var problems = 0;
        string? hostProblem = null;
        (bool Ok, string Line) tables;
        if (runtime is null)
        {
            lines = await Doctor.ReportAsync(OpenReceiveRuntime.ReadEnvironment(services.GetService<IConfiguration>()), null, null, null, cancellationToken, cwd).ConfigureAwait(false);
            tables = (false, "unknown — AddOpenReceive<THost>() is not registered");
        }
        else
        {
            lines = await runtime.DoctorAsync(!skipWallet, cancellationToken).ConfigureAwait(false);
            lines = lines.Select(line => line.StartsWith("Agent skills:", StringComparison.Ordinal) ? Doctor.AgentSkillsLine(cwd, Environment.GetEnvironmentVariable("HOME")) : line).ToList();
            hostProblem = await HostResolutionProblemAsync(runtime.HostType).ConfigureAwait(false);
            tables = await runtime.TablesReportAsync(cancellationToken).ConfigureAwait(false);
        }
        foreach (var raw in lines)
        {
            var line = raw;
            if (line.StartsWith("  host:", StringComparison.Ordinal))
            {
                if (runtime is null)
                {
                    line = $"  host:             NOT CONFIGURED — run `{Run} install`, then register it with builder.Services.AddOpenReceive<OpenReceiveHost>(…)";
                    problems++;
                }
                else if (hostProblem is not null)
                {
                    line += $" — FAILED: the service provider cannot build it: {hostProblem}";
                    problems++;
                }
            }
            else if (line.StartsWith("  engine mounted:   unknown", StringComparison.Ordinal))
            {
                line = "  engine mounted:   no — call app.MapOpenReceive(\"/openreceive\") before app.TryRunOpenReceiveCommandAsync(args)";
                problems++;
            }
            else if (line.StartsWith("  wallet preflight:", StringComparison.Ordinal))
            {
                await stdout.WriteLineAsync($"  tables:           {tables.Line}").ConfigureAwait(false);
                if (!tables.Ok) problems++;
                if (line.Contains("FAILED", StringComparison.Ordinal)) problems++;
                if (skipWallet) line = "  wallet preflight: skipped (--no-wallet)";
                else if (runtime is null) line = "  wallet preflight: skipped — AddOpenReceive<THost>() is not registered";
            }
            else if (line.StartsWith("  NWC_URI:", StringComparison.Ordinal) && line.EndsWith("unset", StringComparison.Ordinal))
            {
                problems++;
            }
            else if (line.Contains("the generated placeholder", StringComparison.Ordinal))
            {
                // install's OpenReceiveHost still allows everyone, or fulfills nothing.
                problems++;
            }
            else if (line.StartsWith("Agent skills: optional", StringComparison.Ordinal))
            {
                line = $"Agent skills: optional — if your agent has no OpenReceive skill yet, run `{Run} skills`";
            }
            await stdout.WriteLineAsync(line).ConfigureAwait(false);
        }
        return problems == 0 ? 0 : 1;
    }

    /// <summary>Why DI cannot build the host (a DbContext it takes is not registered, say); null when it can.</summary>
    private async Task<string?> HostResolutionProblemAsync(Type hostType)
    {
        try
        {
            // Async disposal: a scoped DbContext (or any IAsyncDisposable-only service) disposes cleanly.
            await using var scope = services.CreateAsyncScope();
            scope.ServiceProvider.GetRequiredService(hostType);
            return null;
        }
        catch (Exception e)
        {
            return Reconciler.SanitizeFailureMessage(e);
        }
    }

    // ----- reconcile / notifications -----

    private OpenReceiveRuntime RequireRuntime() =>
        services.GetService<OpenReceiveRuntime>()
        ?? throw new ConfigurationException($"AddOpenReceive<THost>() is not registered. Run `{Run} install`, then add builder.Services.AddOpenReceive<OpenReceiveHost>(options => options.UseConnection(...)) to Program.cs.");

    private async Task<int> ReconcileAsync(CancellationToken cancellationToken)
    {
        var checks = await RequireRuntime().ReconcileAsync(cancellationToken).ConfigureAwait(false);
        await stdout.WriteLineAsync($"openreceive reconcile checked {checks.Count} pending attempt(s)").ConfigureAwait(false);
        return 0;
    }

    private async Task<int> NotificationsAsync(CancellationToken cancellationToken)
    {
        var runtime = RequireRuntime();
        var env = runtime.Environment();
        var engine = await runtime.GetEngineAsync(cancellationToken).ConfigureAwait(false);
        using var stopping = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        void Stop(PosixSignalContext context)
        {
            context.Cancel = true;
            stopping.Cancel();
        }
        using var sigint = PosixSignalRegistration.Create(PosixSignal.SIGINT, Stop);
        using var sigterm = PosixSignalRegistration.Create(PosixSignal.SIGTERM, Stop);
        await stdout.WriteLineAsync(
            $"openreceive notifications listening for NWC-02 payment_received and reconciling every {NotificationsWorker.IntervalFromEnvironment(env)}s. "
            + "Notifications are authenticated wallet data; the periodic pass covers notifications missed while this worker was down.").ConfigureAwait(false);
        await stdout.FlushAsync(CancellationToken.None).ConfigureAwait(false);
        try
        {
            await engine.NotificationsWorker(env).RunAsync(stopping.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (stopping.IsCancellationRequested)
        {
        }
        await stdout.WriteLineAsync("openreceive notifications stopped").ConfigureAwait(false);
        return 0;
    }

    // ----- install -----

    private async Task<int> InstallAsync(IReadOnlyDictionary<string, string?> options)
    {
        var directory = ProjectDirectory ?? FindProjectDirectory();
        var result = new OpenReceiveScaffold(directory, AppAssembly, Now(), DialectFromRuntime()).Install(
            options.GetValueOrDefault("namespace"),
            options.GetValueOrDefault("context"),
            options.GetValueOrDefault("dialect"),
            options.ContainsKey("sql"),
            options.ContainsKey("force"));
        await stdout.WriteLineAsync($"openreceive install in {directory}").ConfigureAwait(false);
        foreach (var line in result) await stdout.WriteLineAsync(line).ConfigureAwait(false);
        return 0;
    }

    /// <summary>
    /// The app's project folder: the content root when it holds the .csproj (dotnet run from the
    /// project), else the folder above the build output that holds &lt;AssemblyName&gt;.csproj
    /// (dotnet run --project from elsewhere), else the content root.
    /// </summary>
    private string FindProjectDirectory()
    {
        var root = services.GetService<IHostEnvironment>()?.ContentRootPath ?? Directory.GetCurrentDirectory();
        if (Directory.Exists(root) && Directory.GetFiles(root, "*.csproj").Length == 1) return root;
        var name = AppAssembly?.GetName().Name;
        if (name is not null)
        {
            for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir is not null; dir = dir.Parent)
            {
                if (File.Exists(Path.Combine(dir.FullName, name + ".csproj"))) return dir.FullName;
            }
        }
        return root;
    }

    /// <summary>The dialect of the database AddOpenReceive was given, when it was.</summary>
    private Storage.SqlDialect? DialectFromRuntime()
    {
        try
        {
            return services.GetService<OpenReceiveRuntime>()?.Options.DatabaseFactory?.Invoke(services).Dialect;
        }
        catch (Exception)
        {
            return null;
        }
    }

    // ----- skills -----

    private async Task<int> SkillsAsync(string dir)
    {
        var cwd = WorkingDirectory ?? Directory.GetCurrentDirectory();
        var target = Path.GetFullPath(Path.IsPathRooted(dir) ? dir : Path.Combine(cwd, dir));
        foreach (var written in BundledSkills.WriteTo(target))
        {
            await stdout.WriteLineAsync($"Wrote {written}").ConfigureAwait(false);
        }
        await stdout.WriteLineAsync($"For Claude Code: {Run} skills --dir .claude/skills").ConfigureAwait(false);
        return 0;
    }
}

/// <summary>The agent skills embedded in this assembly at build time (the repository's skills/ tree).</summary>
internal static class BundledSkills
{
    public const string ResourcePrefix = "openreceive-skills/";

    public static readonly IReadOnlyList<string> Names = new[] { "integrate-openreceive", "debug-openreceive-payment" };

    /// <summary>Replaces each bundled skill's directory under <paramref name="target"/>; returns the directories written.</summary>
    public static IReadOnlyList<string> WriteTo(string target)
    {
        var assembly = typeof(BundledSkills).Assembly;
        var resources = assembly.GetManifestResourceNames()
            .Where(name => name.StartsWith(ResourcePrefix, StringComparison.Ordinal))
            .Select(name => (Resource: name, Path: name[ResourcePrefix.Length..].Replace('\\', '/')))
            .ToList();
        foreach (var skill in Names)
        {
            if (!resources.Any(r => r.Path == $"{skill}/SKILL.md"))
            {
                throw new ConfigurationException($"Bundled skill missing: {skill}. This build of OpenReceive.AspNetCore has no skills; reinstall the package, or run `npx skills add OpenReceive/openreceive`.");
            }
        }
        var written = new List<string>();
        foreach (var skill in Names)
        {
            var destination = Path.Combine(target, skill);
            if (Directory.Exists(destination)) Directory.Delete(destination, recursive: true);
            else if (File.Exists(destination)) File.Delete(destination);
            foreach (var (resource, path) in resources.Where(r => r.Path.StartsWith(skill + "/", StringComparison.Ordinal)))
            {
                var file = Path.Combine(target, path.Replace('/', Path.DirectorySeparatorChar));
                Directory.CreateDirectory(Path.GetDirectoryName(file)!);
                using var input = assembly.GetManifestResourceStream(resource)!;
                using var output = File.Create(file);
                input.CopyTo(output);
            }
            written.Add(destination);
        }
        return written;
    }
}
