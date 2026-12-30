using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Logging;
using OpenReceive.Server;
using OpenReceive.Support;

namespace OpenReceive.Storage;

/// <summary>
/// The library-owned payment-attempt ledger. <see cref="SqlPaymentRepository"/> is the shipped
/// implementation; a custom implementation is the documented escape hatch (never the
/// quickstart). Every method may throw <see cref="ConflictException"/> for the payer-facing
/// refusals the engine defines (already paid, live attempt on the same rail).
/// </summary>
public interface IPaymentRepository
{
    /// <summary>Newest first, ties on payment_hash descending.</summary>
    Task<IReadOnlyList<PaymentRecord>> ListForReferenceAsync(string reference, CancellationToken cancellationToken = default);

    /// <summary>One attempt by its globally unique hash (any status), or null.</summary>
    Task<PaymentRecord?> FindByPaymentHashAsync(string paymentHash, CancellationToken cancellationToken = default);

    /// <summary>
    /// The attempt a mounted route is about: an exact hash when the payer named one; for the
    /// create actions the reusable live attempt on that rail (or null to mint); for the swap
    /// read/refund actions the newest swap attempt.
    /// </summary>
    Task<PaymentRecord?> SelectedForAsync(string reference, string action, string? paymentHash = null, string? payInAsset = null, long? now = null, CancellationToken cancellationToken = default);

    /// <summary>Commit one attempt row before payer instructions are exposed, serialized per reference. Idempotent for a repeated payment_hash.</summary>
    Task<PaymentRecord> CommitAttemptAsync(string reference, string paymentHash, JsonObject checkout, JsonObject? swapData = null, string? clientIp = null, CancellationToken cancellationToken = default);

    /// <summary>Attempt rows for one client IP inserted at or after <paramref name="since"/> (the rate-limit window on inserted_at).</summary>
    Task<long> CountAttemptsFromIpAsync(string clientIp, long since, CancellationToken cancellationToken = default);

    /// <summary>
    /// Write-once settlement. <paramref name="fulfill"/> runs INSIDE the settlement transaction
    /// and only for the reference's first settled attempt; a later sibling is recorded with
    /// status_reason <c>duplicate_settlement</c> and never fulfills. Returns whether this call fulfilled.
    /// </summary>
    Task<bool> MarkPaidOnceAsync(string paymentHash, long paidAt, JsonObject? details, Func<PaymentSettlement, Task> fulfill, CancellationToken cancellationToken = default);

    /// <summary>Apply a terminal reconciliation transition while the row is still pending (idempotent).</summary>
    Task RecordReconciliationAsync(string paymentHash, string status, long observedAt, string reason, CancellationToken cancellationToken = default);

    /// <summary>Pending attempts for the next wallet scan, oldest first, one batch per pass (capped at 200).</summary>
    Task<IReadOnlyList<PendingAttempt>> ReconcilableAttemptsAsync(JsonObject? after = null, int limit = SqlPaymentRepository.ReconcileBatchSize, CancellationToken cancellationToken = default);

    /// <summary>A pending attempt by hash — the notification shortcut must not wait for a backlog.</summary>
    Task<PendingAttempt?> FindPendingAttemptAsync(string paymentHash, CancellationToken cancellationToken = default);

    /// <summary>Claim the durable scan lease and its saved scheduler, or null when busy.</summary>
    Task<ReconcileGateClaim?> ClaimReconcileGateAsync(long now, int intervalSeconds, int leaseSeconds = 10, CancellationToken cancellationToken = default);

    /// <summary>Only the live claim owner may advance durable scheduling state.</summary>
    Task<bool> CheckpointReconcileGateAsync(ReconcileGateClaim claim, JsonObject scheduler, long now, bool release = false, CancellationToken cancellationToken = default);
}

/// <summary>
/// Engine-owned payment attempts in the host's database over ADO.NET (the PHP
/// SqlPaymentRepository and Rails OpenReceivePayment twin). An order may have many
/// historical attempts; each row is direct Lightning or exactly one provider swap attempt;
/// commits serialize on an OpenReceive-owned per-reference lock; settlement is write-once;
/// "already paid" means any settled row; live means pending and unexpired.
/// </summary>
public sealed partial class SqlPaymentRepository : IPaymentRepository, IAbsenceClosureRepair
{
    public const int ReuseBufferSeconds = 60;
    /// <summary>Oldest-first page size for one reconciliation pass.</summary>
    public const int ReconcileBatchSize = 200;
    /// <summary>Namespacing seed for the postgres per-reference advisory lock, shared with every engine.</summary>
    public const long AdvisoryLockSeed = 8_210_223;
    public const int LockTimeoutSeconds = 10;
    /// <summary>Meta row that records the one-time <see cref="IAbsenceClosureRepair"/> ran on this database.</summary>
    public const string AbsenceRequeueKey = "absence_closures_requeued";
    /// <summary>How far back, on created_at, the one-time repair looks for attempts to requeue.</summary>
    public const int AbsenceRequeueLookbackSeconds = 90 * 86_400;
    /// <summary>The repair takes the newest attempts, at most this many: half a scan batch, so live attempts share its window.</summary>
    public const int AbsenceRequeueLimit = 100;

    internal const string AlreadyPaid = "This reference is already paid.";
    internal const string LiveConflict = "An unpaid checkout for this payment method is already in progress for this reference.";
    internal const string MultiLiveConflict = "This reference has multiple unpaid checkouts in progress for this payment method; wait for them to expire before creating another.";

    [GeneratedRegex("^[0-9a-f]{64}$")]
    private static partial Regex LowerHex64();

    [GeneratedRegex("^[A-Za-z0-9._:-]{1,120}$")]
    private static partial Regex DecisionId();

    private readonly IOpenReceiveDatabase _db;
    private readonly Func<long> _clock;
    private readonly string _table;

    public MetaStore Meta { get; }
    public IOpenReceiveDatabase Database => _db;

    /// <summary>Where a pending row that cannot be read is reported. The engine sets its own logger when none is set.</summary>
    public ILogger? Logger { get; set; }
    public string Table => _table;

    public SqlPaymentRepository(IOpenReceiveDatabase db, Func<long>? clock = null, string table = PaymentsSchema.DefaultTable, string metaTable = PaymentsSchema.DefaultMetaTable)
    {
        PaymentsSchema.AssertIdentifier(table);
        _db = db;
        _clock = clock ?? Clocks.System;
        _table = table;
        Meta = new MetaStore(db, metaTable);
    }

    private string Limit(string selectAfterKeyword, long limit) => _db.Dialect == SqlDialect.SqlServer
        ? $"SELECT TOP ({limit.ToString(CultureInfo.InvariantCulture)}) {selectAfterKeyword}"
        : $"SELECT {selectAfterKeyword} LIMIT {limit.ToString(CultureInfo.InvariantCulture)}";

    private async Task<T> WithSession<T>(Func<DbSession, Task<T>> work, CancellationToken cancellationToken)
    {
        await using var connection = await _db.OpenConnectionAsync(cancellationToken).ConfigureAwait(false);
        return await work(new DbSession(connection, null, _db.Dialect)).ConfigureAwait(false);
    }

    public async Task<IReadOnlyList<PaymentRecord>> ListForReferenceAsync(string reference, CancellationToken cancellationToken = default)
    {
        await Meta.AssertSupportedSchemaAsync(cancellationToken).ConfigureAwait(false);
        return await WithSession(session => RowsForReference(session, reference, cancellationToken), cancellationToken).ConfigureAwait(false);
    }

    public async Task<PaymentRecord?> FindByPaymentHashAsync(string paymentHash, CancellationToken cancellationToken = default)
    {
        await Meta.AssertSupportedSchemaAsync(cancellationToken).ConfigureAwait(false);
        var hash = paymentHash.Trim().ToLowerInvariant();
        return await WithSession(session => FindByHash(session, hash, cancellationToken), cancellationToken).ConfigureAwait(false);
    }

    public async Task<PaymentRecord?> SelectedForAsync(string reference, string action, string? paymentHash = null, string? payInAsset = null, long? now = null, CancellationToken cancellationToken = default)
    {
        await Meta.AssertSupportedSchemaAsync(cancellationToken).ConfigureAwait(false);
        var at = now ?? _clock();
        if (!string.IsNullOrWhiteSpace(paymentHash))
        {
            var selected = await FindByPaymentHashAsync(paymentHash, cancellationToken).ConfigureAwait(false);
            return selected?.Reference == reference ? selected : null;
        }
        var attempts = await ListForReferenceAsync(reference, cancellationToken).ConfigureAwait(false);
        if (action is "checkout.create" or "swap.create")
        {
            if (AnySettled(attempts)) throw new ConflictException(AlreadyPaid);
            var matching = LiveAt(attempts, at).Where(row => MatchesCreateAction(row, action, payInAsset)).ToList();
            if (matching.Count > 1) throw new ConflictException(MultiLiveConflict);
            var candidate = matching.FirstOrDefault();
            return candidate is null || !IsReusable(candidate, at) ? null : candidate;
        }
        if (action is "swap.read" or "swap.refund") attempts = attempts.Where(row => row.IsSwap).ToList();
        return attempts.FirstOrDefault();
    }

    public async Task<PaymentRecord> CommitAttemptAsync(string reference, string paymentHash, JsonObject checkout, JsonObject? swapData = null, string? clientIp = null, CancellationToken cancellationToken = default)
    {
        await Meta.AssertSupportedSchemaAsync(cancellationToken).ConfigureAwait(false);
        var hash = paymentHash.ToLowerInvariant();
        if (!LowerHex64().IsMatch(hash)) throw new ArgumentException("invalid payment_hash");
        if (reference.Length == 0) throw new ArgumentException("reference is required");
        var snapshot = Json.Clone(checkout);
        var swap = swapData is null || swapData.Count == 0 ? null : Json.Clone(swapData);
        return await WithReferenceLockAsync(reference, async tx =>
        {
            var same = await FindByHash(tx, hash, cancellationToken).ConfigureAwait(false);
            if (same is not null)
            {
                if (same.Reference != reference) throw new ConflictException("payment hash belongs to another reference");
                return same;
            }
            var existing = await RowsForReference(tx, reference, cancellationToken).ConfigureAwait(false);
            if (AnySettled(existing)) throw new ConflictException(AlreadyPaid);
            var now = _clock();
            foreach (var live in LiveAt(existing, now))
            {
                var decision = LiveAttemptCommitDecision(live, swap, now);
                if (decision == "conflict") throw new ConflictException(LiveConflict);
                if (decision == "supersede")
                {
                    // Marked, not closed: the invoice stays payable until it expires wallet-side, and
                    // closing it on the local clock would drop it out of the scan set.
                    await tx.ExecuteAsync($"UPDATE {_table} SET status_reason = 'superseded', updated_at = ? WHERE payment_hash = ? AND status = 'pending'",
                        new object?[] { new DbTimestamp(now), live.PaymentHash }, cancellationToken).ConfigureAwait(false);
                }
            }
            var createdAt = AttemptCreatedAt(snapshot);
            var expiresAt = AttemptExpiresAt(snapshot, swap);
            await tx.ExecuteAsync(
                $"INSERT INTO {_table} (reference, payment_hash, status, status_reason, paid_at, expires_at, checkout_data, swap_data, client_ip, inserted_at, created_at, updated_at)\n"
                + "VALUES (?, ?, 'pending', NULL, NULL, ?, ?, ?, ?, ?, ?, ?)",
                new object?[]
                {
                    reference,
                    hash,
                    new DbTimestamp(expiresAt),
                    Json.Encode(snapshot),
                    swap is null ? null : Json.Encode(swap),
                    string.IsNullOrWhiteSpace(clientIp) ? null : clientIp,
                    new DbTimestamp(now),
                    new DbTimestamp(createdAt),
                    new DbTimestamp(now),
                }, cancellationToken).ConfigureAwait(false);
            return await FindByHash(tx, hash, cancellationToken).ConfigureAwait(false)
                ?? throw new InvalidOperationException("committed attempt row could not be read back");
        }, cancellationToken).ConfigureAwait(false);
    }

    public Task<long> CountAttemptsFromIpAsync(string clientIp, long since, CancellationToken cancellationToken = default) => WithSession(async session =>
    {
        // inserted_at is stamped once from the local clock and never changes (rate-limit-window.json).
        var rows = await session.QueryAsync($"SELECT COUNT(*) AS n FROM {_table} WHERE client_ip = ? AND inserted_at >= ?",
            new object?[] { clientIp, new DbTimestamp(since) }, cancellationToken).ConfigureAwait(false);
        return Convert.ToInt64(rows[0]["n"], CultureInfo.InvariantCulture);
    }, cancellationToken);

    public async Task<bool> MarkPaidOnceAsync(string paymentHash, long paidAt, JsonObject? details, Func<PaymentSettlement, Task> fulfill, CancellationToken cancellationToken = default)
    {
        await Meta.AssertSupportedSchemaAsync(cancellationToken).ConfigureAwait(false);
        var hash = paymentHash.ToLowerInvariant();
        var payment = await FindByPaymentHashAsync(hash, cancellationToken).ConfigureAwait(false);
        if (payment is null) return false;
        return await WithReferenceLockAsync(payment.Reference, async tx =>
        {
            var rows = await RowsForReference(tx, payment.Reference, cancellationToken).ConfigureAwait(false);
            var row = rows.FirstOrDefault(candidate => candidate.PaymentHash == hash);
            if (row is null || row.Status != "pending") return false;
            var first = !AnySettled(rows);
            await tx.ExecuteAsync($"UPDATE {_table} SET status = 'settled', status_reason = ?, paid_at = ?, updated_at = ? WHERE payment_hash = ?",
                new object?[] { first ? null : "duplicate_settlement", new DbTimestamp(paidAt), new DbTimestamp(_clock()), hash }, cancellationToken).ConfigureAwait(false);
            if (first) await fulfill(new PaymentSettlement(row.Reference, hash, paidAt, details is null ? null : Json.Clone(details), tx)).ConfigureAwait(false);
            return first;
        }, cancellationToken).ConfigureAwait(false);
    }

    public async Task RecordReconciliationAsync(string paymentHash, string status, long observedAt, string reason, CancellationToken cancellationToken = default)
    {
        await Meta.AssertSupportedSchemaAsync(cancellationToken).ConfigureAwait(false);
        if (status is not ("expired" or "failed" or "attention")) throw new ArgumentException($"invalid reconciliation status: {status}");
        var hash = paymentHash.ToLowerInvariant();
        var payment = await FindByPaymentHashAsync(hash, cancellationToken).ConfigureAwait(false);
        if (payment is null) return;
        // Settlement, repair and automated closure serialize on the same lock.
        await WithReferenceLockAsync(payment.Reference, async tx =>
        {
            await tx.ExecuteAsync($"UPDATE {_table} SET status = ?, status_reason = ?, updated_at = ? WHERE payment_hash = ? AND status = 'pending'",
                new object?[] { status, reason, new DbTimestamp(observedAt), hash }, cancellationToken).ConfigureAwait(false);
            return true;
        }, cancellationToken).ConfigureAwait(false);
    }

    public async Task<IReadOnlyList<PendingAttempt>> ReconcilableAttemptsAsync(JsonObject? after = null, int limit = ReconcileBatchSize, CancellationToken cancellationToken = default)
    {
        await Meta.AssertSupportedSchemaAsync(cancellationToken).ConfigureAwait(false);
        (DbTimestamp Stamp, string Hash)? cursor = after is null
            ? null
            : (new DbTimestamp(Json.Long(after["created_at"]) ?? 0), Json.String(after["payment_hash"]) ?? "");
        var bounded = Math.Max(1, Math.Min(ReconcileBatchSize, limit));
        return await WithSession(async session =>
        {
            var attempts = new List<PendingAttempt>(bounded);
            while (true)
            {
                var wanted = bounded - attempts.Count;
                var where = cursor is null ? "" : " AND (created_at > ? OR (created_at = ? AND payment_hash > ?))";
                var args = cursor is { } at ? new object?[] { at.Stamp, at.Stamp, at.Hash } : Array.Empty<object?>();
                var sql = Limit($"payment_hash, created_at, checkout_data FROM {_table} WHERE status = 'pending'{where} ORDER BY created_at ASC, payment_hash ASC", wanted);
                var rows = await session.QueryAsync(sql, args, cancellationToken).ConfigureAwait(false);
                foreach (var row in rows)
                {
                    try
                    {
                        attempts.Add(AttemptFromRow(row));
                    }
                    catch (InvalidOperationException e)
                    {
                        // One row that cannot be read must not keep every other payment from being
                        // found. It is passed over and stays pending, for a person to look at. The
                        // message names the column and the payment hash, never the value.
                        Logger?.LogError("[openreceive] payment.reconcile.unreadable_row: a pending payment attempt cannot be checked: {Error}", e.Message);
                    }
                }
                // The scheduler reads a batch shorter than the batch size as the end of the ledger,
                // so the rows passed over are made up for from the rows after them: a full page
                // with an unreadable row in it is not the end of the list.
                if (rows.Count < wanted || attempts.Count >= bounded) return (IReadOnlyList<PendingAttempt>)attempts;
                var last = rows[^1];
                cursor = (new DbTimestamp(Timestamps.FromDb(last["created_at"], "created_at")), (string)last["payment_hash"]!);
            }
        }, cancellationToken).ConfigureAwait(false);
    }

    public async Task<PendingAttempt?> FindPendingAttemptAsync(string paymentHash, CancellationToken cancellationToken = default)
    {
        await Meta.AssertSupportedSchemaAsync(cancellationToken).ConfigureAwait(false);
        return await WithSession(async session =>
        {
            var rows = await session.QueryAsync($"SELECT payment_hash, created_at, checkout_data FROM {_table} WHERE payment_hash = ? AND status = 'pending'",
                new object?[] { paymentHash.ToLowerInvariant() }, cancellationToken).ConfigureAwait(false);
            return rows.Count == 0 ? null : AttemptFromRow(rows[0]);
        }, cancellationToken).ConfigureAwait(false);
    }

    public Task<ReconcileGateClaim?> ClaimReconcileGateAsync(long now, int intervalSeconds, int leaseSeconds = 10, CancellationToken cancellationToken = default) =>
        Meta.ClaimReconcileGateAsync(now, intervalSeconds, leaseSeconds, cancellationToken);

    public Task<bool> CheckpointReconcileGateAsync(ReconcileGateClaim claim, JsonObject scheduler, long now, bool release = false, CancellationToken cancellationToken = default) =>
        Meta.CheckpointReconcileGateAsync(claim, scheduler, now, release, cancellationToken);

    /// <summary>Bounded, read-only operator report of closed attempts worth a review. No route calls this.</summary>
    public async Task<(IReadOnlyList<JsonObject> Candidates, int Scanned, JsonObject? NextCursor)> MaintenanceCandidatesAsync(JsonObject? after = null, int limit = 100, CancellationToken cancellationToken = default)
    {
        await Meta.AssertSupportedSchemaAsync(cancellationToken).ConfigureAwait(false);
        limit = Math.Max(1, Math.Min(1000, limit));
        var where = "";
        var args = new List<object?>();
        if (after is not null)
        {
            where = " AND (updated_at > ? OR (updated_at = ? AND payment_hash > ?))";
            var stamp = new DbTimestamp(Json.Long(after["updated_at"]) ?? 0);
            args.AddRange(new object?[] { stamp, stamp, Json.String(after["payment_hash"]) ?? "" });
        }
        var sql = Limit($"* FROM {_table} WHERE status IN ('attention', 'expired'){where} ORDER BY updated_at, payment_hash", limit);
        var rows = await WithSession(session => session.QueryAsync(sql, args.ToArray(), cancellationToken), cancellationToken).ConfigureAwait(false);
        var candidates = rows.Select(RepairCandidate).OfType<JsonObject>().ToList();
        JsonObject? next = null;
        if (rows.Count == limit)
        {
            var last = rows[^1];
            next = new JsonObject { ["updated_at"] = Timestamps.FromDb(last["updated_at"], "updated_at"), ["payment_hash"] = (string?)last["payment_hash"] };
        }
        return (candidates, rows.Count, next);
    }

    /// <summary>Requeue a reviewed exact snapshot once, under the same reference lock as settlement.</summary>
    public async Task<bool> RequeueReviewedAttemptAsync(JsonObject candidate, string decisionId, CancellationToken cancellationToken = default)
    {
        if (!DecisionId().IsMatch(decisionId)) throw new ArgumentException("decision_id must be a nonsecret operator ticket identifier (letters, digits, . _ : -).");
        var hash = Json.String(candidate["payment_hash"]) ?? "";
        var payment = await FindByPaymentHashAsync(hash, cancellationToken).ConfigureAwait(false);
        if (payment is null) return false;
        return await WithReferenceLockAsync(payment.Reference, async tx =>
        {
            var rows = await tx.QueryAsync($"SELECT * FROM {_table} WHERE payment_hash = ?", new object?[] { hash }, cancellationToken).ConfigureAwait(false);
            if (rows.Count == 0 || !Json.DeepEquals(RepairCandidate(rows[0]), candidate)) return false;
            var auditKey = $"repair:{hash}:{decisionId}";
            if (await Meta.MetaKeyExists(tx, auditKey, cancellationToken).ConfigureAwait(false)) return false;
            var now = _clock();
            var changed = await tx.ExecuteAsync($"UPDATE {_table} SET status = 'pending', status_reason = 'operator_requeue', updated_at = ? WHERE payment_hash = ? AND status = ? AND updated_at = ?",
                new object?[] { new DbTimestamp(now), hash, Json.String(candidate["status"]), new DbTimestamp(Json.Long(candidate["updated_at"]) ?? 0) }, cancellationToken).ConfigureAwait(false);
            if (changed != 1) return false;
            await Meta.InsertMetaRow(tx, auditKey, Json.Encode(new JsonObject
            {
                ["candidate"] = candidate.DeepClone(),
                ["decision_id"] = decisionId,
                ["requeued_at"] = now,
            }), cancellationToken).ConfigureAwait(false);
            return true;
        }, cancellationToken).ConfigureAwait(false);
    }

    public async Task<bool> AbsenceClosuresRequeuedAsync(CancellationToken cancellationToken = default)
    {
        await Meta.AssertSupportedSchemaAsync(cancellationToken).ConfigureAwait(false);
        return await Meta.HasAsync(AbsenceRequeueKey, cancellationToken).ConfigureAwait(false);
    }

    public async Task<int> RequeueAbsenceClosuresAsync(long now, CancellationToken cancellationToken = default)
    {
        if (await AbsenceClosuresRequeuedAsync(cancellationToken).ConfigureAwait(false)) return 0;
        var sql = Limit($"payment_hash, reference, checkout_data FROM {_table} WHERE status = 'expired' AND status_reason = 'not_found_after_expiry' AND created_at >= ? ORDER BY created_at DESC, payment_hash DESC", AbsenceRequeueLimit);
        var rows = await WithSession(session => session.QueryAsync(sql, new object?[] { new DbTimestamp(now - AbsenceRequeueLookbackSeconds) }, cancellationToken), cancellationToken).ConfigureAwait(false);
        var requeued = 0;
        foreach (var row in rows)
        {
            var hash = (string)row["payment_hash"]!;
            JsonObject checkout;
            try
            {
                checkout = ParseRowJson(row["checkout_data"] as string, "checkout_data", hash);
            }
            catch (InvalidOperationException)
            {
                // An unreadable row stays closed and must not keep the repair from finishing.
                continue;
            }
            // A host-timed attempt was always scanned without an upper bound: its closure stands.
            if ((Json.String(checkout["created_at_source"]) ?? "host") != "wallet") continue;
            // Settlement, repair and automated closure serialize on the same lock. A database
            // error here ends the repair before it is marked done, so a later pass runs it again.
            requeued += await WithReferenceLockAsync((string)row["reference"]!, tx => tx.ExecuteAsync(
                $"UPDATE {_table} SET status = 'pending', status_reason = 'requeued_for_rescan', updated_at = ? WHERE payment_hash = ? AND status = 'expired' AND status_reason = 'not_found_after_expiry'",
                new object?[] { new DbTimestamp(now), hash }, cancellationToken), cancellationToken).ConfigureAwait(false);
        }
        await Meta.PutIfAbsentAsync(AbsenceRequeueKey, Json.Encode(new JsonObject { ["requeued_at"] = now, ["requeued"] = requeued }), cancellationToken).ConfigureAwait(false);
        return requeued;
    }

    private JsonObject? RepairCandidate(IReadOnlyDictionary<string, object?> row)
    {
        var status = (string?)row["status"];
        if (status is not ("attention" or "expired")) return null;
        var record = RecordFromRow(row);
        var walletExpiry = SettlementExpiresAt(record.Checkout, record.PaymentHash);
        var updatedAt = Timestamps.FromDb(row["updated_at"], "updated_at");
        string? reason = record.Status == "attention" ? "operator_attention" : null;
        if (record.IsSwap && record.StatusReason is "not_found_after_expiry" or "no_finality_after_expiry" or "unsettled_after_expiry"
            && walletExpiry > record.ExpiresAt && updatedAt >= record.ExpiresAt + Reconciliation.ExpiryGraceSeconds
            && updatedAt < walletExpiry + Reconciliation.ExpiryGraceSeconds)
        {
            reason = "early_deposit_deadline_closure";
        }
        if (reason is null) return null;
        return new JsonObject
        {
            ["reference"] = record.Reference,
            ["payment_hash"] = record.PaymentHash,
            ["status"] = record.Status,
            ["status_reason"] = record.StatusReason,
            ["updated_at"] = updatedAt,
            ["instruction_expires_at"] = record.ExpiresAt,
            ["wallet_expires_at"] = walletExpiry,
            ["reason"] = reason,
        };
    }

    /// <summary>
    /// The per-reference serialization boundary for commit and settlement. Postgres: a
    /// transaction-scoped advisory lock with the shared seed. MySQL: GET_LOCK is
    /// session-scoped, so it is taken before BEGIN and released after COMMIT. SQL Server:
    /// sp_getapplock owned by the transaction, released by its COMMIT or ROLLBACK. SQLite:
    /// BEGIN IMMEDIATE serializes writers. The payment_hash UNIQUE index is the backstop on
    /// every dialect.
    /// </summary>
    public async Task<T> WithReferenceLockAsync<T>(string reference, Func<DbSession, Task<T>> work, CancellationToken cancellationToken = default)
    {
        if (reference.Length == 0) throw new ArgumentException("reference is required");
        await using var connection = await _db.OpenConnectionAsync(cancellationToken).ConfigureAwait(false);
        var lockName = "openreceive:" + Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(reference)))[..40];
        var bare = new DbSession(connection, null, _db.Dialect);
        if (_db.Dialect == SqlDialect.MySql)
        {
            var acquired = await bare.QueryAsync("SELECT GET_LOCK(?, ?) AS acquired", new object?[] { lockName, LockTimeoutSeconds }, cancellationToken).ConfigureAwait(false);
            if (Convert.ToInt64(acquired[0]["acquired"] ?? 0L, CultureInfo.InvariantCulture) != 1)
            {
                throw new TimeoutException("Timed out taking the OpenReceive lock for this reference.");
            }
            try
            {
                return await InTransaction(connection, work, null, cancellationToken).ConfigureAwait(false);
            }
            finally
            {
                try
                {
                    await bare.QueryAsync("SELECT RELEASE_LOCK(?) AS released", new object?[] { lockName }, CancellationToken.None).ConfigureAwait(false);
                }
                catch (Exception)
                {
                    // The release fails only on a session that is gone, and MySQL frees a session's
                    // locks when it ends. What the transaction did, or its own error, is the outcome.
                }
            }
        }
        return await InTransaction(connection, work, async tx =>
        {
            if (_db.Dialect == SqlDialect.Postgres)
            {
                await tx.QueryAsync("SELECT pg_advisory_xact_lock(hashtextextended(?, ?))", new object?[] { reference, AdvisoryLockSeed }, cancellationToken).ConfigureAwait(false);
            }
            else if (_db.Dialect == SqlDialect.SqlServer)
            {
                var rows = await tx.QueryAsync(
                    "DECLARE @openreceive_lock INT;\n"
                    + "EXEC @openreceive_lock = sp_getapplock @Resource = ?, @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = ?;\n"
                    + "SELECT @openreceive_lock AS acquired",
                    new object?[] { lockName, LockTimeoutSeconds * 1000 }, cancellationToken).ConfigureAwait(false);
                if (Convert.ToInt64(rows[0]["acquired"], CultureInfo.InvariantCulture) < 0)
                {
                    throw new TimeoutException("Timed out taking the OpenReceive lock for this reference.");
                }
            }
        }, cancellationToken).ConfigureAwait(false);
    }

    private async Task<T> InTransaction<T>(System.Data.Common.DbConnection connection, Func<DbSession, Task<T>> work, Func<DbSession, Task>? before, CancellationToken cancellationToken)
    {
        await using var transaction = await connection.BeginTransactionAsync(cancellationToken).ConfigureAwait(false);
        var tx = new DbSession(connection, transaction, _db.Dialect);
        try
        {
            if (before is not null) await before(tx).ConfigureAwait(false);
            var result = await work(tx).ConfigureAwait(false);
            await transaction.CommitAsync(cancellationToken).ConfigureAwait(false);
            return result;
        }
        catch
        {
            try
            {
                await transaction.RollbackAsync(CancellationToken.None).ConfigureAwait(false);
            }
            catch (Exception)
            {
                // The server may already have ended the transaction (deadlock, lost connection).
            }
            throw;
        }
    }

    /// <summary>"conflict", "supersede" or "ignore" for a live attempt against an incoming commit.</summary>
    public static string LiveAttemptCommitDecision(PaymentRecord live, JsonObject? incomingSwapData, long now)
    {
        var incomingIsSwap = incomingSwapData is { Count: > 0 };
        if (live.IsSwap != incomingIsSwap) return "ignore";
        if (incomingIsSwap && live.SwapPayInAsset != Json.String(incomingSwapData!["provider_order"]?["pay_in_asset"])) return "ignore";
        return IsReusable(live, now) ? "conflict" : "supersede";
    }

    public static bool IsReusable(PaymentRecord payment, long now) => payment.ExpiresAt - now > ReuseBufferSeconds;

    private static bool AnySettled(IEnumerable<PaymentRecord> rows) => rows.Any(row => row.Status == "settled");

    /// <summary>A superseded row stays pending so the scan keeps covering it, but it is no longer offered to a payer.</summary>
    private static IEnumerable<PaymentRecord> LiveAt(IEnumerable<PaymentRecord> rows, long now) =>
        rows.Where(row => row.Status == "pending" && row.ExpiresAt > now && row.StatusReason != "superseded");

    private static bool MatchesCreateAction(PaymentRecord payment, string action, string? payInAsset)
    {
        if (action == "checkout.create") return !payment.IsSwap;
        if (!payment.IsSwap) return false;
        return string.IsNullOrEmpty(payInAsset) || payment.SwapPayInAsset == payInAsset;
    }

    private static long AttemptExpiresAt(JsonObject checkout, JsonObject? swapData) =>
        Integers.Parse(swapData?["provider_order"]?["expires_at"] ?? checkout["expires_at"] ?? checkout["expiresAt"], "expires_at");

    private static long AttemptCreatedAt(JsonObject checkout) => Integers.Parse(checkout["created_at"] ?? checkout["createdAt"], "created_at");

    private async Task<IReadOnlyList<PaymentRecord>> RowsForReference(DbSession session, string reference, CancellationToken cancellationToken)
    {
        var rows = await session.QueryAsync($"SELECT * FROM {_table} WHERE reference = ? ORDER BY created_at DESC, payment_hash DESC",
            new object?[] { reference }, cancellationToken).ConfigureAwait(false);
        // Only the exact reference counts. A MySQL table made before the binary collation matches
        // "Order-1" to "order-1", and MySQL and SQL Server both match a trailing space; taken as
        // one order, the second could not check out and was shown as paid when the first had paid.
        return rows.Where(row => string.Equals(row["reference"] as string, reference, StringComparison.Ordinal)).Select(RecordFromRow).ToList();
    }

    private async Task<PaymentRecord?> FindByHash(DbSession session, string hash, CancellationToken cancellationToken)
    {
        var rows = await session.QueryAsync($"SELECT * FROM {_table} WHERE payment_hash = ?", new object?[] { hash }, cancellationToken).ConfigureAwait(false);
        return rows.Count == 0 ? null : RecordFromRow(rows[0]);
    }

    private static PaymentRecord RecordFromRow(IReadOnlyDictionary<string, object?> row)
    {
        var hash = (string)row["payment_hash"]!;
        var swap = row["swap_data"] as string;
        return new PaymentRecord(
            (string)row["reference"]!,
            hash,
            (string)row["status"]!,
            row["status_reason"] as string,
            Timestamps.OptionalFromDb(row["paid_at"], "paid_at"),
            Timestamps.FromDb(row["expires_at"], "expires_at"),
            Timestamps.FromDb(row["created_at"], "created_at"),
            Timestamps.FromDb(row["inserted_at"], "inserted_at"),
            ParseRowJson(row["checkout_data"] as string, "checkout_data", hash),
            string.IsNullOrEmpty(swap) ? null : ParseRowJson(swap, "swap_data", hash),
            row["client_ip"] as string);
    }

    /// <summary>The message carries the column and payment hash only — never the value, which may hold server-only swap credentials.</summary>
    private static JsonObject ParseRowJson(string? value, string column, string hash)
    {
        try
        {
            if (value is not null && JsonNode.Parse(value) is JsonObject parsed) return parsed;
        }
        catch (System.Text.Json.JsonException)
        {
        }
        throw new InvalidOperationException($"Corrupt {column} JSON on openreceive payment attempt {hash}; the row cannot be read.");
    }

    /// <summary>The wallet invoice's own expiry from the checkout snapshot (never a swap's provider deadline).</summary>
    public static long SettlementExpiresAt(JsonObject checkout, string hash)
    {
        var value = checkout["expires_at"] ?? checkout["expiresAt"];
        long? parsed = Json.Long(value);
        if (parsed is null && Json.String(value) is { } text && text.Length > 0 && text.All(char.IsAsciiDigit)) parsed = long.Parse(text, CultureInfo.InvariantCulture);
        if (parsed is not { } expiry || expiry <= 0)
        {
            throw new InvalidOperationException($"Corrupt checkout_data wallet expiry on openreceive payment attempt {hash}.");
        }
        return expiry;
    }

    private static PendingAttempt AttemptFromRow(IReadOnlyDictionary<string, object?> row)
    {
        var hash = (string)row["payment_hash"]!;
        var checkout = ParseRowJson(row["checkout_data"] as string, "checkout_data", hash);
        return new PendingAttempt(
            hash,
            Timestamps.FromDb(row["created_at"], "created_at"),
            Json.String(checkout["created_at_source"]) ?? "host",
            SettlementExpiresAt(checkout, hash));
    }
}
