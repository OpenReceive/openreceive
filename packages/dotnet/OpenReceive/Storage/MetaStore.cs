using System.Data.Common;
using System.Text.Json.Nodes;
using OpenReceive.Server;
using OpenReceive.Support;

namespace OpenReceive.Storage;

/// <summary>
/// Engine-owned key/value/rev rows in the host database: the durable reconcile gate every
/// worker and process on this database shares (rapid OpenReceive calls collapse to one real
/// wallet scan per interval), and the installed schema-version marker the engine refuses to
/// run past. The JS claimReconcileGate / Rails OpenReceiveMeta / PHP MetaStore twin, with
/// the same JSON gate document, so engines sharing one database share one gate.
/// </summary>
public sealed class MetaStore
{
    public const string ReconcileGateKey = "transaction_scan_gate";
    public const string SchemaVersionKey = "schema_version";
    public const int CasRetries = 6;
    /// <summary>Beyond this, a claim stamped in the future is a backwards clock step, not a fresh claim.</summary>
    public const int ClockSkewSeconds = 60;
    public const int MaxCheckpointBytes = 128 * 1024;
    public const int MaxWindows = 2;
    public const int MaxCohort = 200;

    private readonly IOpenReceiveDatabase _db;
    private readonly string _table;
    private volatile bool _schemaChecked;

    public MetaStore(IOpenReceiveDatabase db, string table = PaymentsSchema.DefaultMetaTable)
    {
        PaymentsSchema.AssertIdentifier(table);
        _db = db;
        _table = table;
    }

    private string Key => _db.Dialect switch
    {
        SqlDialect.MySql => "`key`",
        SqlDialect.SqlServer => "[key]",
        _ => "key",
    };

    private string SelectOne(string columns, string where) => _db.Dialect == SqlDialect.SqlServer
        ? $"SELECT TOP (1) {columns} FROM {_table} WHERE {where}"
        : $"SELECT {columns} FROM {_table} WHERE {where} LIMIT 1";

    private async Task<T> WithSession<T>(Func<DbSession, Task<T>> work, CancellationToken cancellationToken)
    {
        await using var connection = await _db.OpenConnectionAsync(cancellationToken).ConfigureAwait(false);
        return await work(new DbSession(connection, null, _db.Dialect)).ConfigureAwait(false);
    }

    /// <summary>
    /// One probe per instance, on the engine's first database touch: a database written by a
    /// NEWER library must not be operated by this one. An absent marker is "not versioned";
    /// a missing TABLE is diagnosed as "the migration never ran here".
    /// </summary>
    public async Task AssertSupportedSchemaAsync(CancellationToken cancellationToken = default)
    {
        if (_schemaChecked) return;
        long? stored;
        try
        {
            stored = await StoredSchemaVersionAsync(cancellationToken).ConfigureAwait(false);
        }
        catch (DbException e) when (IsMissingTableError(e))
        {
            throw new ConfigurationException(
                $"The {_table} table does not exist — the OpenReceive tables have not been migrated in this database. "
                + "Run the statements from OpenReceive.Storage.PaymentsSchema.Statements() through your migration workflow. "
                + "https://openreceive.org/guides/storage.md", e);
        }
        catch (DbException)
        {
            // Any other failure keeps the silent pre-versioned behavior; the real query surfaces it.
            return;
        }
        if (stored is { } version && version > PaymentsSchema.SchemaVersion)
        {
            throw new ConfigurationException(
                $"{_table} reports openreceive schema version {version}, newer than this library's {PaymentsSchema.SchemaVersion}. "
                + "Upgrade OpenReceive before serving this database.");
        }
        _schemaChecked = true;
    }

    public Task<long?> StoredSchemaVersionAsync(CancellationToken cancellationToken = default) => WithSession<long?>(async session =>
    {
        var rows = await session.QueryAsync(SelectOne("value", $"{Key} = ?"), new object?[] { SchemaVersionKey }, cancellationToken).ConfigureAwait(false);
        if (rows.Count == 0) return null;
        try
        {
            return Integers.Parse(Convert.ToString(rows[0]["value"], System.Globalization.CultureInfo.InvariantCulture), "schema_version");
        }
        catch (ArgumentException)
        {
            return null;
        }
    }, cancellationToken);

    /// <summary>
    /// Claim the durable global reconcile gate: optimistic compare-and-set over one shared
    /// row. Returns the claimed token and scheduler, or null (gate_busy) when another worker
    /// scanned within <paramref name="intervalSeconds"/>. The winner is identified by reading
    /// back its own token. A failed scan leaves claimed_at in place so a broken wallet cannot
    /// stampede.
    /// </summary>
    public async Task<ReconcileGateClaim?> ClaimReconcileGateAsync(long now, int intervalSeconds, int leaseSeconds = 10, CancellationToken cancellationToken = default)
    {
        await AssertSupportedSchemaAsync(cancellationToken).ConfigureAwait(false);
        return await WithSession<ReconcileGateClaim?>(async session =>
        {
            for (var attempt = 0; attempt < CasRetries; attempt++)
            {
                var rows = await ReadGate(session, cancellationToken).ConfigureAwait(false);
                var current = rows.Count == 0 ? new JsonObject() : ParseGate(rows[0]["value"]);
                var claimed = Json.Long(current["claimed_at"]);
                var leaseUntil = Json.Long(current["lease_until"]) ?? 0;
                if (claimed is { } c && (IsFreshTimestamp(now, c, intervalSeconds) || (leaseUntil > now && c <= now + ClockSkewSeconds)))
                {
                    return null;
                }
                // The interval also runs from the end of the last pass.
                if (Json.Long(current["finished_at"]) is { } finished && IsFreshTimestamp(now, finished, intervalSeconds)) return null;
                var token = Guid.NewGuid().ToString();
                var scheduler = current["scheduler"] as JsonObject ?? EmptyScheduler();
                var state = new JsonObject
                {
                    ["version"] = 1,
                    ["claimed_at"] = now,
                    ["token"] = token,
                    ["lease_until"] = now + leaseSeconds,
                    ["interval_seconds"] = intervalSeconds,
                    ["scheduler"] = scheduler.DeepClone(),
                };
                var encoded = Json.Encode(state);
                if (rows.Count == 0)
                {
                    await InsertIfAbsent(session, ReconcileGateKey, encoded, cancellationToken).ConfigureAwait(false);
                }
                else
                {
                    await session.ExecuteAsync($"UPDATE {_table} SET value = ?, rev = rev + 1 WHERE {Key} = ? AND rev = ?",
                        new object?[] { encoded, ReconcileGateKey, Convert.ToInt64(rows[0]["rev"], System.Globalization.CultureInfo.InvariantCulture) }, cancellationToken).ConfigureAwait(false);
                }
                var readback = await ReadGate(session, cancellationToken).ConfigureAwait(false);
                if (readback.Count > 0 && (string?)readback[0]["value"] == encoded)
                {
                    return new ReconcileGateClaim(token, (JsonObject)scheduler.DeepClone());
                }
            }
            return null;
        }, cancellationToken).ConfigureAwait(false);
    }

    /// <summary>Only the live claim owner may advance durable scheduling state.</summary>
    public async Task<bool> CheckpointReconcileGateAsync(ReconcileGateClaim claim, JsonObject scheduler, long now, bool release = false, CancellationToken cancellationToken = default)
    {
        await AssertSupportedSchemaAsync(cancellationToken).ConfigureAwait(false);
        if (scheduler["windows"] is JsonArray windows)
        {
            if (windows.Count > MaxWindows) throw new ArgumentException("Reconciliation checkpoint exceeded its bounded cohort queue.");
            foreach (var window in windows)
            {
                if (window?["attempts"] is JsonArray attempts && attempts.Count > MaxCohort)
                {
                    throw new ArgumentException("Reconciliation checkpoint exceeded its bounded cohort queue.");
                }
            }
        }
        return await WithSession(async session =>
        {
            for (var attempt = 0; attempt < CasRetries; attempt++)
            {
                var rows = await ReadGate(session, cancellationToken).ConfigureAwait(false);
                if (rows.Count == 0) return false;
                var state = ParseGate(rows[0]["value"]);
                if (Json.String(state["token"]) != claim.Token || (Json.Long(state["lease_until"]) ?? 0) <= now) return false;
                state["scheduler"] = scheduler.DeepClone();
                if (release)
                {
                    state["lease_until"] = 0;
                    state["finished_at"] = now;
                }
                var encoded = Json.Encode(state);
                if (System.Text.Encoding.UTF8.GetByteCount(encoded) > MaxCheckpointBytes) throw new ArgumentException("Reconciliation checkpoint exceeded 128 KiB.");
                await session.ExecuteAsync($"UPDATE {_table} SET value = ?, rev = rev + 1 WHERE {Key} = ? AND rev = ?",
                    new object?[] { encoded, ReconcileGateKey, Convert.ToInt64(rows[0]["rev"], System.Globalization.CultureInfo.InvariantCulture) }, cancellationToken).ConfigureAwait(false);
                var readback = await ReadGate(session, cancellationToken).ConfigureAwait(false);
                if (readback.Count > 0 && (string?)readback[0]["value"] == encoded) return true;
            }
            return false;
        }, cancellationToken).ConfigureAwait(false);
    }

    /// <summary>The raw gate document, for diagnostics and tests. Holds no wallet payload or credential.</summary>
    public Task<string?> ReadGateDocumentAsync(CancellationToken cancellationToken = default) => WithSession(async session =>
    {
        var rows = await ReadGate(session, cancellationToken).ConfigureAwait(false);
        return rows.Count == 0 ? null : (string?)rows[0]["value"];
    }, cancellationToken);

    /// <summary>Whether a row with this key exists: a marker for work that runs once per database.</summary>
    public Task<bool> HasAsync(string key, CancellationToken cancellationToken = default) =>
        WithSession(session => MetaKeyExists(session, key, cancellationToken), cancellationToken);

    /// <summary>Write a marker row; a row already there is left as it is.</summary>
    public Task PutIfAbsentAsync(string key, string value, CancellationToken cancellationToken = default) =>
        WithSession(session => InsertIfAbsent(session, key, value, cancellationToken), cancellationToken);

    internal async Task<bool> MetaKeyExists(DbSession session, string key, CancellationToken cancellationToken)
    {
        var rows = await session.QueryAsync(SelectOne("value", $"{Key} = ?"), new object?[] { key }, cancellationToken).ConfigureAwait(false);
        return rows.Count > 0;
    }

    internal Task InsertMetaRow(DbSession session, string key, string value, CancellationToken cancellationToken) =>
        session.ExecuteAsync($"INSERT INTO {_table} ({Key}, value, rev) VALUES (?, ?, 0)", new object?[] { key, value }, cancellationToken);

    internal string KeyColumn => Key;

    public static JsonObject EmptyScheduler() => new() { ["cursor"] = null, ["windows"] = new JsonArray() };

    private Task<IReadOnlyList<IReadOnlyDictionary<string, object?>>> ReadGate(DbSession session, CancellationToken cancellationToken) =>
        session.QueryAsync(SelectOne("value, rev", $"{Key} = ?"), new object?[] { ReconcileGateKey }, cancellationToken);

    private Task<int> InsertIfAbsent(DbSession session, string key, string value, CancellationToken cancellationToken)
    {
        var sql = _db.Dialect switch
        {
            SqlDialect.Postgres => $"INSERT INTO {_table} (key, value, rev) VALUES (?, ?, 0) ON CONFLICT (key) DO NOTHING",
            SqlDialect.MySql => $"INSERT IGNORE INTO {_table} (`key`, value, rev) VALUES (?, ?, 0)",
            // Two inserters can both pass NOT EXISTS; the loser's duplicate-key error is swallowed.
            SqlDialect.SqlServer => "BEGIN TRY\n"
                + $"  INSERT INTO {_table} ([key], value, rev) SELECT ?, ?, 0 WHERE NOT EXISTS (SELECT 1 FROM {_table} WHERE [key] = ?)\n"
                + "END TRY\nBEGIN CATCH\n  IF ERROR_NUMBER() NOT IN (2601, 2627) THROW;\nEND CATCH",
            _ => $"INSERT OR IGNORE INTO {_table} (key, value, rev) VALUES (?, ?, 0)",
        };
        var args = _db.Dialect == SqlDialect.SqlServer ? new object?[] { key, value, key } : new object?[] { key, value };
        return session.ExecuteAsync(sql, args, cancellationToken);
    }

    private static JsonObject ParseGate(object? value)
    {
        JsonObject state;
        try
        {
            state = JsonNode.Parse(Convert.ToString(value, System.Globalization.CultureInfo.InvariantCulture) ?? "") as JsonObject ?? new JsonObject();
        }
        catch (System.Text.Json.JsonException)
        {
            state = new JsonObject();
        }
        var version = Json.Long(state["version"]) ?? 0;
        if (version > 1) throw new ConfigurationException("Unsupported reconciliation checkpoint version; upgrade OpenReceive.");
        // Coordinated upgrades discard derived cursors only, never attempt rows.
        return version == 1 ? state : new JsonObject { ["scheduler"] = EmptyScheduler() };
    }

    /// <summary>True when <paramref name="timestamp"/> is inside <paramref name="windowSeconds"/> of <paramref name="now"/>, allowing for skew.</summary>
    public static bool IsFreshTimestamp(long now, long timestamp, long windowSeconds)
    {
        var age = now - timestamp;
        if (age < -ClockSkewSeconds) return false;
        return age < windowSeconds;
    }

    /// <summary>sqlite "no such table"; postgres 42P01; mysql 1146 / 42S02; sql server 208 "Invalid object name".</summary>
    internal static bool IsMissingTableError(Exception error)
    {
        var message = error.Message;
        var state = (error as DbException)?.SqlState;
        return message.Contains("no such table", StringComparison.Ordinal)
            || state is "42P01" or "42S02"
            || message.Contains("42P01", StringComparison.Ordinal)
            || message.Contains("42S02", StringComparison.Ordinal)
            || System.Text.RegularExpressions.Regex.IsMatch(message, "relation .+ does not exist", System.Text.RegularExpressions.RegexOptions.IgnoreCase)
            || System.Text.RegularExpressions.Regex.IsMatch(message, "Table '.+' doesn't exist", System.Text.RegularExpressions.RegexOptions.IgnoreCase)
            || message.Contains("Invalid object name", StringComparison.Ordinal);
    }
}
