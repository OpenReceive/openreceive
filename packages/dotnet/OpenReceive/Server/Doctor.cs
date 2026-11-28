using System.Text.Json;
using System.Text.Json.Nodes;
using OpenReceive.Nwc;
using OpenReceive.Wallet;

namespace OpenReceive.Server;

/// <summary>
/// Step 0 of the agent directions, as report lines. PRESENCE ONLY: no secret is ever printed,
/// echoed or partially shown — every credential line is "set" or "unset", which is what makes
/// the output safe to paste into an issue.
/// </summary>
public static class Doctor
{
    /// <param name="walletCheck">Builds the service (and with it the receive-only preflight); return it so the report can prove the wallet accepts the code. A throw is reported, never raised.</param>
    public static async Task<IReadOnlyList<string>> ReportAsync(
        IReadOnlyDictionary<string, string?> env,
        IOpenReceiveHost? host = null,
        Func<CancellationToken, Task<Service>>? walletCheck = null,
        string? mountedAt = null,
        CancellationToken cancellationToken = default,
        string? workingDirectory = null,
        string? homeDirectory = null)
    {
        string Set(string name) => string.IsNullOrWhiteSpace(env.GetValueOrDefault(name)) ? "unset" : "set";
        var lines = new List<string>
        {
            "OpenReceive doctor",
            $"  NWC_URI:          {Set("NWC_URI")}",
            $"  LSC_URI_PRIMARY:  {Set("LSC_URI_PRIMARY")}",
            $"  LSC_URI_BACKUP:   {Set("LSC_URI_BACKUP")}",
        };
        if (host is null)
        {
            lines.Add("  host:             NOT CONFIGURED — implement OpenReceive.IOpenReceiveHost and register it with AddOpenReceive<THost>()");
        }
        else
        {
            var type = HostType(host);
            lines.Add($"  host:             {type.FullName}");
            lines.Add("  authorize:        " + (typeof(IPlaceholderAuthorize).IsAssignableFrom(type) ? "the generated placeholder (allow-all) — replace it" : "set"));
            lines.Add("  amount_for:       set");
            lines.Add("  on_paid:          " + (typeof(IPlaceholderOnPaid).IsAssignableFrom(type) ? "the generated placeholder (logging-only) — replace it" : "set"));
        }
        lines.Add("  engine mounted:   " + (mountedAt is null ? "unknown — the host maps the routes with app.MapOpenReceive()" : $"at {mountedAt}"));
        lines.Add("  wallet preflight: " + await WalletReportAsync(walletCheck, cancellationToken).ConfigureAwait(false));
        lines.Add(AgentSkillsLine(workingDirectory ?? Directory.GetCurrentDirectory(), homeDirectory ?? Environment.GetEnvironmentVariable("HOME")));
        return lines;
    }

    /// <summary>Where an agent already finds the integrate-openreceive skill; Doctor suggests an install only when it finds none.</summary>
    public static string AgentSkillsLine(string cwd, string? home)
    {
        foreach (var dir in new[] { ".agents/skills", ".claude/skills" })
        {
            if (File.Exists(Path.Combine(cwd, dir, "integrate-openreceive", "SKILL.md"))) return $"Agent skills: installed ({dir}/integrate-openreceive)";
        }
        var settings = new List<(string Label, string File)>
        {
            (".claude/settings.local.json", Path.Combine(cwd, ".claude", "settings.local.json")),
            (".claude/settings.json", Path.Combine(cwd, ".claude", "settings.json")),
        };
        if (!string.IsNullOrEmpty(home)) settings.Add(("~/.claude/settings.json", Path.Combine(home, ".claude", "settings.json")));
        foreach (var (label, file) in settings)
        {
            try
            {
                if (File.Exists(file) && JsonNode.Parse(File.ReadAllText(file)) is JsonObject parsed
                    && parsed["enabledPlugins"]?["openreceive@openreceive"] is JsonValue v && v.GetValueKind() == JsonValueKind.True)
                {
                    return $"Agent skills: installed ({label} enables the openreceive plugin)";
                }
            }
            catch (Exception)
            {
                // Missing or not JSON: Claude Code would not load the plugin from it either.
            }
        }
        return "Agent skills: optional — if your agent has no OpenReceive skill yet, run `npx skills add OpenReceive/openreceive`";
    }

    /// <summary>Boot-time warnings for a host still shipping the scaffolded placeholders.</summary>
    public static IReadOnlyList<string> PlaceholderWarnings(IOpenReceiveHost host)
    {
        var type = HostType(host);
        var warnings = new List<string>();
        if (typeof(IPlaceholderAuthorize).IsAssignableFrom(type))
        {
            warnings.Add("[openreceive] authorize is the generated placeholder (allow-all): anyone holding an order reference can mint invoices, poll status and request refunds for it. Replace it before going live. https://openreceive.org/guides/authorization.md");
        }
        if (typeof(IPlaceholderOnPaid).IsAssignableFrom(type))
        {
            warnings.Add("[openreceive] onPaid is the generated placeholder (logging-only): orders will be recorded as settled without being fulfilled. Replace it before going live. https://openreceive.org/guides/api-reference.md");
        }
        return warnings;
    }

    /// <summary>The host's own type, seen through a DI proxy.</summary>
    public static Type HostType(IOpenReceiveHost host) => host is IOpenReceiveHostProxy proxy ? proxy.HostType : host.GetType();

    /// <summary>
    /// A wallet publishes its methods for anyone to read, so a wrong secret passes the
    /// preflight. Only a signed request proves the wallet accepts this code, and reading a
    /// history row changes nothing.
    /// </summary>
    public static async Task ProveCodeAcceptedAsync(IReceiveNwcClient client, CancellationToken cancellationToken = default)
    {
        try
        {
            await client.ListTransactionsAsync(new JsonObject { ["limit"] = 1 }, cancellationToken).ConfigureAwait(false);
        }
        catch (Exception e) when (e is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
        {
            var code = NwcErrors.Normalize(e).Code;
            if (code == "UNAUTHORIZED")
            {
                throw new InvalidOperationException($"the wallet refused this code (UNAUTHORIZED). The secret in NWC_URI is wrong, or the connection was removed from the wallet. Get a fresh receive-only code: {NwcUri.CodeHelpUrl}", e);
            }
            if (code is "TIMEOUT" or "WALLET_UNAVAILABLE")
            {
                throw new InvalidOperationException("the wallet published its details but did not answer a signed request. The secret in NWC_URI may be wrong, or the wallet may be offline. Copy the code from your wallet again and rerun.", e);
            }
            throw;
        }
    }

    private static async Task<string> WalletReportAsync(Func<CancellationToken, Task<Service>>? walletCheck, CancellationToken cancellationToken)
    {
        if (walletCheck is null) return "skipped — no wallet check was supplied";
        try
        {
            var service = await walletCheck(cancellationToken).ConfigureAwait(false);
            await ProveCodeAcceptedAsync(service.NwcClient, cancellationToken).ConfigureAwait(false);
            return "ok — the wallet answered and is receive-only";
        }
        catch (Exception e)
        {
            return "FAILED — " + Reconciler.SanitizeFailureMessage(e);
        }
    }
}
