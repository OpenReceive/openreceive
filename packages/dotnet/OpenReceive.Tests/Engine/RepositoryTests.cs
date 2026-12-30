using System.Text.Json.Nodes;
using OpenReceive.Server;
using OpenReceive.Storage;
using OpenReceive.Support;

namespace OpenReceive.Tests.Engine;

/// <summary>
/// The library repository and the durable gate on every dialect: commit serialization per
/// reference, live/supersede/conflict, write-once settlement with the first-settled-attempt
/// fulfillment rule, rollback of a failing host write, and the schema-version guard.
/// </summary>
public sealed class RepositoryTests
{
    [Theory]
    [MemberData(nameof(TestDb.Dialects), MemberType = typeof(TestDb))]
    public async Task ConcurrentCommitsForOneReferenceLeaveOneLiveAttemptPerRail(string dialect)
    {
        await using var db = await TestDb.CreateAsync(dialect);
        long now = 1000;
        var repo = db.Repository(() => now);
        // Twelve workers race distinct invoices for one reference on one rail: exactly one wins,
        // the others are refused with the one agreed live-attempt string.
        var results = await Task.WhenAll(Enumerable.Range(1, 12).Select(async i =>
        {
            var hash = TestDb.Counter(i);
            try
            {
                await db.Repository(() => now).CommitAttemptAsync("race", hash, TestDb.Checkout("race", hash, 1000, 1600));
                return "inserted";
            }
            catch (ConflictException e)
            {
                Assert.Equal(SqlPaymentRepository.LiveConflict, e.Message);
                return "conflict";
            }
        }));
        Assert.Equal(1, results.Count(r => r == "inserted"));
        Assert.Equal(1, await db.CountAsync("reference = ?", "race"));
        // A swap attempt is another rail: it lives beside the Lightning one.
        var swapHash = TestDb.Counter(100);
        await repo.CommitAttemptAsync("race", swapHash, TestDb.Checkout("race", swapHash, 1000, 2800), TestDb.SwapData("USDT_TRON", 1900));
        Assert.Equal(2, await db.CountAsync("reference = ? AND status = 'pending'", "race"));
        // Idempotent for a repeated hash, refused for a hash that belongs to another reference.
        var winner = (await repo.ListForReferenceAsync("race")).Single(r => !r.IsSwap);
        Assert.Equal(winner.PaymentHash, (await repo.CommitAttemptAsync("race", winner.PaymentHash, winner.Checkout)).PaymentHash);
        await Assert.ThrowsAsync<ConflictException>(() => repo.CommitAttemptAsync("other", winner.PaymentHash, winner.Checkout));
    }

    [Theory]
    [MemberData(nameof(TestDb.Dialects), MemberType = typeof(TestDb))]
    public async Task ANearlyExpiredAttemptIsSupersededNotClosed(string dialect)
    {
        await using var db = await TestDb.CreateAsync(dialect);
        long now = 1000;
        var repo = db.Repository(() => now);
        var first = TestDb.Counter(1);
        await repo.CommitAttemptAsync("order", first, TestDb.Checkout("order", first, 1000, 1600));
        Assert.Equal(first, (await repo.SelectedForAsync("order", "checkout.create"))!.PaymentHash);
        now = 1550; // inside the 60 s reuse buffer: not reusable, so a create mints again
        Assert.Null(await repo.SelectedForAsync("order", "checkout.create"));
        var second = TestDb.Counter(2);
        await repo.CommitAttemptAsync("order", second, TestDb.Checkout("order", second, 1550, 2150));
        var rows = await repo.ListForReferenceAsync("order");
        Assert.Equal(new[] { (second, "pending", (string?)null), (first, "pending", "superseded") }, rows.Select(r => (r.PaymentHash, r.Status, r.StatusReason)));
        // Swap read/refund select the newest swap attempt only.
        Assert.Null(await repo.SelectedForAsync("order", "swap.read"));
        Assert.Equal(first, (await repo.SelectedForAsync("order", "payment.check", first))!.PaymentHash);
        Assert.Null(await repo.SelectedForAsync("someone-else", "payment.check", first));
    }

    [Theory]
    [MemberData(nameof(TestDb.Dialects), MemberType = typeof(TestDb))]
    public async Task SettlementIsWriteOnceAndOnlyTheFirstSettledAttemptFulfills(string dialect)
    {
        await using var db = await TestDb.CreateAsync(dialect);
        await db.ExecuteAsync("CREATE TABLE " + db.Table + "_credits (reference VARCHAR(255))");
        long now = 1000;
        var repo = db.Repository(() => now);
        var first = TestDb.Counter(1);
        var sibling = TestDb.Counter(2);
        await repo.CommitAttemptAsync("paid", first, TestDb.Checkout("paid", first, 1000, 1600));
        await repo.CommitAttemptAsync("paid", sibling, TestDb.Checkout("paid", sibling, 1000, 2800), TestDb.SwapData("USDC_SOL", 1900));
        var credits = db.Table + "_credits";
        Func<PaymentSettlement, Task> credit = s => s.Session!.ExecuteAsync($"INSERT INTO {credits} (reference) VALUES (?)", s.Reference);
        // A host write that throws rolls the settlement back with it.
        await Assert.ThrowsAsync<InvalidOperationException>(() => repo.MarkPaidOnceAsync(first, 950, null, async s =>
        {
            await credit(s);
            throw new InvalidOperationException("synthetic host rollback");
        }));
        Assert.Equal("pending", (await repo.FindByPaymentHashAsync(first))!.Status);
        Assert.Empty(await db.QueryAsync($"SELECT * FROM {credits}"));
        // Replays race: the settlement lands once, the fulfillment runs once.
        var outcomes = await Task.WhenAll(Enumerable.Range(0, 6).Select(_ => db.Repository(() => now).MarkPaidOnceAsync(first, 950, new JsonObject { ["observed_at"] = 1000 }, credit)));
        Assert.Equal(1, outcomes.Count(o => o));
        Assert.Single(await db.QueryAsync($"SELECT * FROM {credits}"));
        // A second paid sibling is recorded, never fulfilled again; a settled row is never overwritten.
        Assert.False(await repo.MarkPaidOnceAsync(sibling, 990, null, credit));
        Assert.False(await repo.MarkPaidOnceAsync(first, 999, null, credit));
        await repo.RecordReconciliationAsync(first, "expired", 5000, "not_found_after_expiry");
        var rows = (await repo.ListForReferenceAsync("paid")).ToDictionary(r => r.PaymentHash);
        Assert.Equal(("settled", (string?)null, (long?)950), (rows[first].Status, rows[first].StatusReason, rows[first].PaidAt));
        Assert.Equal(("settled", (string?)"duplicate_settlement", (long?)990), (rows[sibling].Status, rows[sibling].StatusReason, rows[sibling].PaidAt));
        Assert.Single(await db.QueryAsync($"SELECT * FROM {credits}"));
        // A paid reference refuses every new attempt.
        var late = TestDb.Counter(3);
        await Assert.ThrowsAsync<ConflictException>(() => repo.CommitAttemptAsync("paid", late, TestDb.Checkout("paid", late)));
        await Assert.ThrowsAsync<ConflictException>(() => repo.SelectedForAsync("paid", "swap.create"));
        // swap_data never reaches the public projection.
        Assert.DoesNotContain("provider_token", rows[sibling].ToPublicJson().ToJsonString());
        Assert.DoesNotContain("provider_token", rows[sibling].ToString());
        await db.ExecuteAsync($"DROP TABLE {credits}");
    }

    [Theory]
    [MemberData(nameof(TestDb.Dialects), MemberType = typeof(TestDb))]
    public async Task ReferencesThatDifferOnlyInCaseOrATrailingSpaceAreDifferentOrders(string dialect)
    {
        await using var db = await TestDb.CreateAsync(dialect);
        long now = 1000;
        var repo = db.Repository(() => now);
        // MySQL's default collation calls these three one value, and so does SQL Server for the
        // trailing space. Taken as one order, the second could not check out while the first had
        // a live invoice, and was shown as paid once the first had paid.
        var references = new[] { "ab3X", "AB3x", "ab3X " };
        var hashes = references.Select((_, index) => TestDb.Counter(index + 1)).ToArray();
        for (var i = 0; i < references.Length; i++)
        {
            await repo.CommitAttemptAsync(references[i], hashes[i], TestDb.Checkout(references[i], hashes[i], 1000, 1600));
        }
        for (var i = 0; i < references.Length; i++)
        {
            Assert.Equal(new[] { hashes[i] }, (await repo.ListForReferenceAsync(references[i])).Select(r => r.PaymentHash));
            Assert.Equal(hashes[i], (await repo.SelectedForAsync(references[i], "checkout.create"))!.PaymentHash);
        }
        Assert.Empty(await repo.ListForReferenceAsync("AB3X"));
        // One is paid: the others are not, and each still fulfills on its own payment.
        Assert.True(await repo.MarkPaidOnceAsync(hashes[0], 1100, null, _ => Task.CompletedTask));
        Assert.Equal("pending", Assert.Single(await repo.ListForReferenceAsync(references[1])).Status);
        Assert.Equal(hashes[2], (await repo.SelectedForAsync(references[2], "checkout.create"))!.PaymentHash);
        Assert.True(await repo.MarkPaidOnceAsync(hashes[1], 1100, null, _ => Task.CompletedTask));
        Assert.True(await repo.MarkPaidOnceAsync(hashes[2], 1100, null, _ => Task.CompletedTask));
        foreach (var reference in references)
        {
            var paid = Assert.Single(await repo.ListForReferenceAsync(reference));
            Assert.Equal(("settled", (string?)null), (paid.Status, paid.StatusReason));
        }
    }

    [Theory]
    [MemberData(nameof(TestDb.Dialects), MemberType = typeof(TestDb))]
    public async Task APendingRowThatCannotBeReadDoesNotKeepTheOthersFromBeingChecked(string dialect)
    {
        await using var db = await TestDb.CreateAsync(dialect);
        long now = 1000;
        var repo = db.Repository(() => now);
        var logger = new ListLogger();
        repo.Logger = logger;
        var broken = TestDb.Counter(1);
        var good = TestDb.Counter(2);
        await repo.CommitAttemptAsync("broken", broken, TestDb.Checkout("broken", broken, 1000, 1600));
        await repo.CommitAttemptAsync("good", good, TestDb.Checkout("good", good, 1001, 1601));
        await db.ExecuteAsync($"UPDATE {db.Table} SET checkout_data = ? WHERE payment_hash = ?", "{\"reference\": \"brok", broken);

        // The unreadable row is passed over and named in the log (its hash and column, never its value).
        Assert.Equal(new[] { good }, (await repo.ReconcilableAttemptsAsync()).Select(a => a.PaymentHash));
        Assert.Contains(logger.Lines, line => line.Contains(broken) && line.Contains("checkout_data") && !line.Contains("\"reference\""));

        // A whole batch of unreadable rows is not the end of the list either.
        var insert = $"INSERT INTO {db.Table} (reference, payment_hash, status, expires_at, checkout_data, inserted_at, created_at, updated_at) VALUES (?, ?, 'pending', ?, ?, ?, ?, ?)";
        var early = new DbTimestamp(900);
        for (var i = 0; i < SqlPaymentRepository.ReconcileBatchSize; i++)
        {
            await db.ExecuteAsync(insert, "junk-" + i, TestDb.Counter(1000 + i), new DbTimestamp(1600), "not json", early, early, early);
        }
        Assert.Equal(new[] { good }, (await repo.ReconcilableAttemptsAsync()).Select(a => a.PaymentHash));
        Assert.Empty(await repo.ReconcilableAttemptsAsync(new JsonObject { ["created_at"] = 1001, ["payment_hash"] = good }));
    }

    /// <summary>
    /// The scheduler reads a batch shorter than the batch size as the end of the ledger. A full
    /// page with one unreadable row in it came back one short, so the pending rows after that
    /// page were not read at all.
    /// </summary>
    [Theory]
    [MemberData(nameof(TestDb.Dialects), MemberType = typeof(TestDb))]
    public async Task AFullPageWithAnUnreadableRowIsNotTheEndOfTheList(string dialect)
    {
        await using var db = await TestDb.CreateAsync(dialect);
        long now = 1000;
        var repo = db.Repository(() => now);
        repo.Logger = new ListLogger();
        const int batch = SqlPaymentRepository.ReconcileBatchSize;
        var early = Enumerable.Range(0, batch).Select(i => TestDb.Counter(1000 + i)).ToArray();
        var later = Enumerable.Range(0, 5).Select(i => TestDb.Counter(5000 + i)).ToArray();
        foreach (var hash in early) await repo.CommitAttemptAsync("early-" + hash[^6..], hash, TestDb.Checkout("early-" + hash[^6..], hash, 900, 1500));
        foreach (var hash in later) await repo.CommitAttemptAsync("later-" + hash[^6..], hash, TestDb.Checkout("later-" + hash[^6..], hash, 1001, 1601));
        var broken = early[57];
        await db.ExecuteAsync($"UPDATE {db.Table} SET checkout_data = ? WHERE payment_hash = ?", "{\"reference\": \"brok", broken);

        // The row passed over is made up for from the rows after the page: the batch is full.
        var first = await repo.ReconcilableAttemptsAsync();
        Assert.Equal(batch, first.Count);
        Assert.DoesNotContain(first, attempt => attempt.PaymentHash == broken);
        Assert.Equal(later.Order(StringComparer.Ordinal).First(), first[^1].PaymentHash);

        // And the walk goes on from the last row it handed out to the rest.
        var rest = await repo.ReconcilableAttemptsAsync(new JsonObject { ["created_at"] = first[^1].CreatedAt, ["payment_hash"] = first[^1].PaymentHash });
        Assert.Equal(later.Order(StringComparer.Ordinal).Skip(1), rest.Select(attempt => attempt.PaymentHash));
        Assert.Equal(early.Where(hash => hash != broken).Concat(later).Order(StringComparer.Ordinal), first.Concat(rest).Select(attempt => attempt.PaymentHash).Order(StringComparer.Ordinal));
    }

    private sealed class ListLogger : Microsoft.Extensions.Logging.ILogger
    {
        public List<string> Lines { get; } = new();
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(Microsoft.Extensions.Logging.LogLevel logLevel) => true;

        public void Log<TState>(Microsoft.Extensions.Logging.LogLevel logLevel, Microsoft.Extensions.Logging.EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter)
        {
            lock (Lines) Lines.Add(formatter(state, exception));
        }
    }

    /// <summary>
    /// The session that held the MySQL lock is gone (a dropped connection), so the release
    /// fails. MySQL frees a session's locks when it ends; the caller must still get the
    /// transaction's own outcome: its result when it committed, its own error when it did not.
    /// </summary>
    [Fact]
    public async Task AFailedMysqlLockReleaseDoesNotReplaceWhatTheTransactionDid()
    {
        var db = new MySqlSessionThatIsGoneAtRelease();
        var repo = new SqlPaymentRepository(db);
        Assert.Equal("committed", await repo.WithReferenceLockAsync("order-1", _ => Task.FromResult("committed")));
        var refusal = await Assert.ThrowsAsync<ConflictException>(() =>
            repo.WithReferenceLockAsync<string>("order-1", _ => throw new ConflictException("This order is already paid.")));
        Assert.Equal("This order is already paid.", refusal.Message);
        // The release is still attempted each time.
        Assert.Equal(2, db.Statements.Count(sql => sql.Contains("RELEASE_LOCK")));
        Assert.Equal(2, db.Statements.Count(sql => sql.Contains("GET_LOCK")));
    }

    [Theory]
    [MemberData(nameof(TestDb.Dialects), MemberType = typeof(TestDb))]
    public async Task TheGateAdmitsOneScannerPerInterval(string dialect)
    {
        await using var db = await TestDb.CreateAsync(dialect);
        var repo = db.Repository();
        var claims = await Task.WhenAll(Enumerable.Range(0, 8).Select(_ => db.Repository().ClaimReconcileGateAsync(1000, 3)));
        Assert.Single(claims, c => c is not null);
        Assert.Null(await repo.ClaimReconcileGateAsync(1002, 3));
        var winner = claims.Single(c => c is not null)!;
        var scheduler = MetaStore.EmptyScheduler();
        scheduler["cursor"] = new JsonObject { ["created_at"] = 1, ["payment_hash"] = TestDb.Counter(1) };
        Assert.True(await repo.CheckpointReconcileGateAsync(winner, scheduler, 1001, release: true));
        // The interval also runs from the end of the last pass.
        Assert.Null(await repo.ClaimReconcileGateAsync(1003, 3));
        var next = await repo.ClaimReconcileGateAsync(1004, 3);
        Assert.NotNull(next);
        Assert.Equal(1, Json.Long(next!.Scheduler["cursor"]?["created_at"]));
        // A stale owner cannot write after a new claim.
        Assert.False(await repo.CheckpointReconcileGateAsync(winner, scheduler, 1004));
        var tooMany = MetaStore.EmptyScheduler();
        for (var i = 0; i < 3; i++) tooMany["windows"]!.AsArray().Add(new JsonObject { ["attempts"] = new JsonArray() });
        await Assert.ThrowsAsync<ArgumentException>(() => repo.CheckpointReconcileGateAsync(next, tooMany, 1004));
    }

    [Theory]
    [MemberData(nameof(TestDb.Dialects), MemberType = typeof(TestDb))]
    public async Task TheSchemaGuardRefusesANewerDatabaseAndNamesAMissingMigration(string dialect)
    {
        await using (var unmigrated = await TestDb.CreateAsync(dialect, migrate: false))
        {
            var error = await Assert.ThrowsAsync<ConfigurationException>(() => unmigrated.Repository().ListForReferenceAsync("x"));
            Assert.Contains("have not been migrated", error.Message);
        }
        await using var db = await TestDb.CreateAsync(dialect);
        // Re-running the statements is harmless.
        await PaymentsSchema.MigrateAsync(db.Database, db.Table, db.MetaTable);
        Assert.Equal(1, await db.Repository().Meta.StoredSchemaVersionAsync());
        var key = dialect switch { "mysql" => "`key`", "sqlserver" => "[key]", _ => "key" };
        await db.ExecuteAsync($"UPDATE {db.MetaTable} SET value = '2' WHERE {key} = 'schema_version'");
        var newer = await Assert.ThrowsAsync<ConfigurationException>(() => db.Repository().ListForReferenceAsync("x"));
        Assert.Contains("newer than this library's 1", newer.Message);
    }

    [Theory]
    [MemberData(nameof(TestDb.Dialects), MemberType = typeof(TestDb))]
    public async Task TheConstraintsRefuseRowsTheEngineWouldNeverWrite(string dialect)
    {
        await using var db = await TestDb.CreateAsync(dialect);
        var insert = $"INSERT INTO {db.Table} (reference, payment_hash, status, expires_at, checkout_data, inserted_at, created_at, updated_at) VALUES (?, ?, ?, ?, '{{}}', ?, ?, ?)";
        var t = new DbTimestamp(1000);
        await db.ExecuteAsync(insert, "ok", TestDb.Counter(1), "pending", t, t, t, t);
        await Assert.ThrowsAnyAsync<System.Data.Common.DbException>(() => db.ExecuteAsync(insert, "dup", TestDb.Counter(1), "pending", t, t, t, t));
        await Assert.ThrowsAnyAsync<System.Data.Common.DbException>(() => db.ExecuteAsync(insert, "upper", TestDb.Counter(2).Replace('0', 'g'), "pending", t, t, t, t));
        await Assert.ThrowsAnyAsync<System.Data.Common.DbException>(() => db.ExecuteAsync(insert, "status", TestDb.Counter(3), "paid", t, t, t, t));
        // References compare exactly: Order-1 and order-1 are two orders on every dialect but MySQL's default collation.
        if (dialect != "mysql")
        {
            var repo = db.Repository(() => 1000);
            await repo.CommitAttemptAsync("Order-1", TestDb.Counter(10), TestDb.Checkout("Order-1", TestDb.Counter(10)));
            Assert.Empty(await repo.ListForReferenceAsync("order-1"));
        }
    }

    [Theory]
    [MemberData(nameof(TestDb.Dialects), MemberType = typeof(TestDb))]
    public async Task AFullSizeCheckpointAndALargeSnapshotFitTheColumns(string dialect)
    {
        await using var db = await TestDb.CreateAsync(dialect);
        var key = dialect switch { "mysql" => "`key`", "sqlserver" => "[key]", _ => "key" };
        // A reconcile checkpoint may reach MetaStore.MaxCheckpointBytes; MySQL TEXT stops at 64 KiB.
        var checkpoint = new string('x', MetaStore.MaxCheckpointBytes);
        var insertMeta = $"INSERT INTO {db.MetaTable} ({key}, value, rev) VALUES (?, ?, 0)";
        var insertRow = $"INSERT INTO {db.Table} (reference, payment_hash, status, expires_at, checkout_data, swap_data, inserted_at, created_at, updated_at) VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?)";
        var t = new DbTimestamp(1000);
        await db.ExecuteAsync(insertMeta, "big-checkpoint", checkpoint);
        await db.ExecuteAsync(insertRow, "big", TestDb.Counter(1), t, checkpoint, checkpoint, t, t, t);
        Assert.Equal(MetaStore.MaxCheckpointBytes, Convert.ToString((await db.QueryAsync($"SELECT value FROM {db.MetaTable} WHERE {key} = ?", "big-checkpoint"))[0]["value"])!.Length);
        if (dialect != "mysql")
        {
            Assert.Empty(PaymentsSchema.UpgradeStatements(db.Database.Dialect));
            return;
        }
        // A table an older release created as TEXT refuses it (strict mode), until the upgrade widens it.
        await db.ExecuteAsync($"DELETE FROM {db.MetaTable} WHERE {key} = ?", "big-checkpoint");
        await db.ExecuteAsync($"DELETE FROM {db.Table} WHERE reference = ?", "big");
        await db.ExecuteAsync($"ALTER TABLE {db.MetaTable} MODIFY value TEXT NOT NULL");
        await db.ExecuteAsync($"ALTER TABLE {db.Table} MODIFY checkout_data TEXT NOT NULL, MODIFY swap_data TEXT NULL");
        await Assert.ThrowsAnyAsync<System.Data.Common.DbException>(() => db.ExecuteAsync(insertMeta, "too-big", checkpoint));
        await Assert.ThrowsAnyAsync<System.Data.Common.DbException>(() => db.ExecuteAsync(insertRow, "too-big", TestDb.Counter(2), t, checkpoint, null, t, t, t));
        for (var run = 0; run < 2; run++)
        {
            foreach (var statement in PaymentsSchema.UpgradeStatements(SqlDialect.MySql, db.Table, db.MetaTable)) await db.ExecuteAsync(statement);
        }
        await db.ExecuteAsync(insertMeta, "fits-now", checkpoint);
        await db.ExecuteAsync(insertRow, "fits-now", TestDb.Counter(3), t, checkpoint, checkpoint, t, t, t);
    }

    [Fact]
    public void TheDdlIsRenderedPerDialectWithTheSameColumnsAndIndexes()
    {
        var columns = new[] { "reference", "payment_hash", "status", "status_reason", "paid_at", "expires_at", "checkout_data", "swap_data", "client_ip", "inserted_at", "created_at", "updated_at" };
        var indexes = new[] { "on_payment_hash", "on_reference_and_created_at", "on_status_and_created_at", "on_client_ip_and_inserted_at" };
        foreach (var dialect in Enum.GetValues<SqlDialect>())
        {
            var ddl = string.Join("\n", PaymentsSchema.Statements(dialect));
            foreach (var column in columns) Assert.Contains($"  {column} ", ddl);
            foreach (var index in indexes) Assert.Contains($"index_openreceive_payments_{index}", ddl);
            Assert.Contains("schema_version", ddl);
            Assert.DoesNotContain("?", ddl);
        }
        var sqlServer = string.Join("\n", PaymentsSchema.Statements(SqlDialect.SqlServer));
        Assert.Contains("reference NVARCHAR(255) COLLATE Latin1_General_100_BIN2 NOT NULL", sqlServer);
        Assert.Contains("checkout_data NVARCHAR(MAX) NOT NULL", sqlServer);
        Assert.Contains("DATETIME2(6)", sqlServer);
        // MySQL TEXT stops at 64 KiB: the JSON columns and the meta value are MEDIUMTEXT, as in JS.
        var mySql = string.Join("\n", PaymentsSchema.Statements(SqlDialect.MySql));
        Assert.Contains("  checkout_data MEDIUMTEXT NOT NULL,", mySql);
        Assert.Contains("  swap_data MEDIUMTEXT,", mySql);
        Assert.Contains("  value MEDIUMTEXT NOT NULL,", mySql);
        // A binary collation on both tables: a reference is compared exactly, as in the JS DDL.
        Assert.Equal(2, mySql.Split(") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin").Length - 1);
        Assert.Throws<ArgumentException>(() => PaymentsSchema.Statements(SqlDialect.Sqlite, "bad name"));
    }

    [Fact]
    public void PlaceholdersAreRewrittenOutsideQuotes()
    {
        Assert.Equal("SELECT @p0, '?', \"?\", @p1", DbSession.RewritePlaceholders("SELECT ?, '?', \"?\", ?", 2));
        Assert.Throws<ArgumentException>(() => DbSession.RewritePlaceholders("SELECT ?", 2));
    }
}
