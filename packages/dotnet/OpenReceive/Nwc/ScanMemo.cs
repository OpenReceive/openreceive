#nullable enable
using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using OpenReceive.Generated;
using Microsoft.Extensions.Logging;

namespace OpenReceive.Nwc;

/// <summary>How a <see cref="LookupInvoiceFallback"/> call ended.</summary>
public enum LookupOutcome
{
    /// <summary>The wallet returned the row.</summary>
    Found,
    /// <summary>The wallet answered NOT_FOUND: the hash is not in this wallet.</summary>
    NotFound,
    /// <summary>lookup_invoice is not granted, or the wallet could not answer.</summary>
    Unavailable,
}

public sealed record LookupResult(LookupOutcome Outcome, NwcTransaction? Row)
{
    public static readonly LookupResult NotFound = new(LookupOutcome.NotFound, null);
    public static readonly LookupResult Unavailable = new(LookupOutcome.Unavailable, null);
}

/// <summary>
/// The optional single-hash fast path (<c>lookup_invoice</c>): consulted only for a hash a
/// wallet walk could not reach. Returns <see cref="LookupOutcome.Unavailable"/> when the
/// connection does not grant the method.
/// </summary>
public delegate Task<LookupResult> LookupInvoiceFallback(string paymentHash, CancellationToken cancellationToken);

/// <summary>
/// The per-connection wallet memo: the JS/Ruby reconcile pass (<c>reconcilePaymentAttempts</c>)
/// transplanted into process memory. It WATCHES the hashes BTCPay monitors — every invoice
/// minted here and every hash BTCPay asks <c>GetInvoice</c> about — and one refresh walks
/// <c>list_transactions</c> for exactly those: from the oldest watched pending invoice
/// (minus <see cref="OverlapSeconds"/>), settled view first, then the inclusive unpaid view
/// for whatever is still missing, stopping as soon as every watched hash is seen. A watched
/// hash leaves the set only when the wallet's own row is terminal, when a successful walk at
/// or after its expiry plus <see cref="ExpiryGraceSeconds"/> still shows it unpaid, or when
/// the wallet proves it absent; an empty set makes a refresh free. A hash a truncated walk
/// could not reach is never closed: it is retried through <see cref="LookupInvoiceFallback"/>
/// when the wallet grants <c>lookup_invoice</c>, and stays pending otherwise.
/// One walk serves every concurrent caller (BTCPay's GetInvoice on creation, on startup for
/// each pending invoice, the listeners' sweeps); the refresh cadence stretches with the age
/// of the newest live invoice (3 s / 6 s / 12 s) and IS the NWC scan budget for the
/// connection; a failed walk spends it too, so a broken wallet is not retried by every caller. It is a cache of wallet truth, not state: two BTCPay workers each hold one.
/// What must outlive the process — each minted invoice's hash, creation and expiry time —
/// is a row in <c>openreceive_invoices</c>; the client records it back here before it
/// watches a hash this memo has forgotten, so a restart changes nothing about how that
/// invoice is walked for or closed. A hash with no stored row, or one whose wallet gave no
/// creation time (the host clock is not a window bound), is of unknown age: it never widens
/// the walk, and is looked up or given one unbounded walk instead. That walk resumes where a
/// failed page left it rather than starting over, so a long history cannot keep it from finishing.
/// A resumed walk proves nothing absent: a hash it did not find stays watched and unreached, and
/// the next refresh walks for it again from the start.
/// A row of unknown age is outside every later window walk (the window starts at the oldest
/// row whose age is known), so its expiry alone never closes it: at its expiry plus grace it
/// gets one more unbounded walk, and it leaves the set only when the wallet was asked about
/// that hash at or after that moment and still showed it unpaid.
/// </summary>
public sealed class ScanMemo
{
    /// <summary>
    /// The lower bound of a walk that has no watched row with a creation time (a hash BTCPay
    /// asked about that has no stored row), and how long an unwatched row stays in memory.
    /// Never a correctness bound on a watched invoice.
    /// </summary>
    public static readonly TimeSpan Window = TimeSpan.FromHours(24);
    public const int OverlapSeconds = 60;
    /// <summary>A sanity cap only: a targeted walk stops as soon as every watched hash is seen.</summary>
    public const int MaxPagesPerView = 10_000;
    /// <summary>A pending row younger than this, seen in a walk, counts as a live checkout for the cadence.</summary>
    public const int FreshInvoiceSeconds = 300;
    /// <summary>Seconds past an invoice's expiry during which it is still walked for (the shared kernel number).</summary>
    public const int ExpiryGraceSeconds = OpenReceiveTables.AttemptExpiryGraceSeconds;

    private sealed class WatchEntry
    {
        public long WatchedAt;
        /// <summary>
        /// The one unbounded walk an unknown hash gets when lookup_invoice is unavailable: spent
        /// when a walk finds the hash or runs uninterrupted to the end of the history.
        /// </summary>
        public bool DeepWalked;
        /// <summary>
        /// A row of unknown age only: the wallet's whole history was walked for it at or after
        /// its expiry plus grace and did not show it paid. Without this, no walk since its first
        /// one looked where the row is, and its expiry would close an invoice that was paid.
        /// </summary>
        public bool ClosingProven;
    }

    /// <summary>
    /// An unbounded walk in progress: the hashes it walks for, its pinned upper bound (so
    /// newer rows cannot shift the offsets under it), and the view and page it reached.
    /// It survives a failed page; the next refresh resumes at that page instead of offset 0.
    /// One that failed before a second page answered starts over, with that refresh's bound.
    /// </summary>
    private sealed class DeepCursor
    {
        public required HashSet<string> Hashes;
        public required long Until;
        public readonly HashSet<string> Seen = new(StringComparer.Ordinal);
        public bool Unpaid;
        public int Offset;
        /// <summary>Continued after a failure: offsets over mutable history can skip a row, so it proves nothing absent.</summary>
        public bool Resumed;
    }

    private readonly ListTransactionsPage _list;
    private readonly LookupInvoiceFallback? _lookup;
    private readonly Func<long> _clock;
    private readonly ILogger _logger;
    private readonly object _gate = new();
    private readonly Dictionary<string, NwcTransaction> _rows = new(StringComparer.Ordinal);
    private readonly Dictionary<string, WatchEntry> _watched = new(StringComparer.Ordinal);
    private readonly Dictionary<string, long> _touched = new(StringComparer.Ordinal);
    private readonly HashSet<string> _settledAnnounced = new(StringComparer.Ordinal);
    private readonly Queue<NwcTransaction> _newlySettled = new();
    private Task? _inflight;
    private long _refreshedAt = long.MinValue;
    private long _walkedAt = long.MinValue;
    private DeepCursor? _deep;
    private bool _complete = true;
    private int _unreached;
    private long? _newestMintedAt;

    public ScanMemo(ListTransactionsPage list, Func<long> clock, ILogger logger, LookupInvoiceFallback? lookup = null)
    {
        _list = list;
        _lookup = lookup;
        _clock = clock;
        _logger = logger;
    }

    /// <summary>When this memo last finished a refresh (unix seconds), or null before the first.</summary>
    public long? RefreshedAt => _refreshedAt == long.MinValue ? null : _refreshedAt;

    /// <summary>False while some watched hash could not be reached by the last walk (truncated, and no lookup).</summary>
    public bool Complete => _complete;

    /// <summary>Watched hashes the last walk could not reach; they stay watched and pending.</summary>
    public int Unreached => _unreached;

    /// <summary>Hashes BTCPay is monitoring through this memo, not yet terminal.</summary>
    public int WatchedCount
    {
        get { lock (_gate) return _watched.Count; }
    }

    /// <summary>
    /// Marks a hash as monitored: it joins every following walk until the wallet's row is
    /// terminal or a walk at or after its expiry plus grace still shows it unpaid.
    /// </summary>
    public void Watch(string paymentHash)
    {
        paymentHash = NwcNormalize.CanonicalHash(paymentHash);
        lock (_gate)
        {
            if (_watched.ContainsKey(paymentHash)) return;
            if (_rows.TryGetValue(paymentHash, out var row) && IsTerminal(row)) return;
            _watched[paymentHash] = new WatchEntry { WatchedAt = _clock() };
        }
    }

    /// <summary>True while the hash is part of the walk set (tests and the doctor).</summary>
    public bool IsWatched(string paymentHash)
    {
        paymentHash = NwcNormalize.CanonicalHash(paymentHash);
        lock (_gate) return _watched.ContainsKey(paymentHash);
    }

    /// <summary>Called by the client after every make_invoice (and by a walk for a fresh pending row) so the cadence tracks live checkouts.</summary>
    public void NoteInvoiceMinted(long createdAt)
    {
        lock (_gate)
        {
            NoteMinted(createdAt);
        }
    }

    /// <summary>
    /// The refresh interval: 3 s while the newest live invoice is under two minutes old,
    /// 6 s under five minutes, else 12 s (settlement-sweeps.md numbers; a cadence
    /// heuristic, never a correctness input).
    /// </summary>
    public TimeSpan CurrentInterval
    {
        get
        {
            long? minted;
            lock (_gate) minted = _newestMintedAt;
            if (minted is null) return TimeSpan.FromSeconds(12);
            var age = _clock() - minted.Value;
            if (age < 120) return TimeSpan.FromSeconds(3);
            if (age < 300) return TimeSpan.FromSeconds(6);
            return TimeSpan.FromSeconds(12);
        }
    }

    /// <summary>Upserts a row learned outside a walk (make_invoice, lookup_invoice, a notification). A settled row never regresses.</summary>
    public void Record(NwcTransaction transaction)
    {
        if (transaction.PaymentHash is null) return;
        lock (_gate)
        {
            Upsert(transaction);
        }
    }

    public NwcTransaction? Lookup(string paymentHash)
    {
        paymentHash = NwcNormalize.CanonicalHash(paymentHash);
        lock (_gate)
        {
            return _rows.TryGetValue(paymentHash, out var row) ? row : null;
        }
    }

    /// <summary>
    /// Refreshes when stale (the last walk, finished or failed, is older than
    /// <see cref="CurrentInterval"/>) or forced, and says
    /// whether a walk ran for this call; concurrent
    /// callers share one walk, and a forced refresh that arrives during a walk runs its own
    /// after it (so a hash watched a moment ago is covered). The walk runs on its own
    /// lifetime: a caller that gives up (an aborted checkout request) stops waiting, it does
    /// not cancel the walk under the listener and everyone else sharing it. Each page request
    /// is bounded by the transport.
    /// </summary>
    public Task<bool> RefreshAsync(bool force, CancellationToken cancellationToken)
    {
        Task work;
        lock (_gate)
        {
            if (_inflight is { IsCompleted: false } running)
            {
                work = force ? _inflight = AfterAsyncThenWalk(running) : running;
            }
            else
            {
                var stale = _walkedAt == long.MinValue || _clock() - _walkedAt >= (long)CurrentInterval.TotalSeconds;
                if (!force && !stale) return Task.FromResult(false);
                work = _inflight = WalkAsync();
            }
        }
        return AwaitedAsync(work, cancellationToken);
    }

    /// <summary>True: a walk ran (or was shared) for this call. False: the memo was fresh and nothing was requested.</summary>
    private static async Task<bool> AwaitedAsync(Task work, CancellationToken cancellationToken)
    {
        await work.WaitAsync(cancellationToken).ConfigureAwait(false);
        return true;
    }

    /// <summary>Settled rows observed since the last drain, in the order they were noticed.</summary>
    public IReadOnlyList<NwcTransaction> DrainNewlySettled()
    {
        lock (_gate)
        {
            if (_newlySettled.Count == 0) return Array.Empty<NwcTransaction>();
            var drained = _newlySettled.ToArray();
            _newlySettled.Clear();
            return drained;
        }
    }

    private static async Task AfterAsync(Task running)
    {
        try { await running.ConfigureAwait(false); }
        catch { /* the earlier walk reports to its own callers */ }
    }

    private async Task AfterAsyncThenWalk(Task running)
    {
        await AfterAsync(running).ConfigureAwait(false);
        await WalkAsync().ConfigureAwait(false);
    }

    private async Task WalkAsync()
    {
        try
        {
            await WalkOnceAsync().ConfigureAwait(false);
        }
        finally
        {
            lock (_gate) _walkedAt = _clock();
        }
    }

    private async Task WalkOnceAsync()
    {
        var now = _clock();
        var lookups = 0;
        var absent = new HashSet<string>(StringComparer.Ordinal);
        var lookedUp = new HashSet<string>(StringComparer.Ordinal);

        // A hash of unknown age (no stored row, or no creation time from the wallet) is asked of the
        // wallet's single-hash path first when it is granted: one request, instead of a window walk.
        List<string> unknownNow;
        lock (_gate) unknownNow = _watched.Keys.Where(hash => !_rows.TryGetValue(hash, out var row) || IsUnknownAge(row)).ToList();
        if (unknownNow.Count > 0 && _lookup is not null)
        {
            foreach (var hash in unknownNow)
            {
                var result = await _lookup(hash, CancellationToken.None).ConfigureAwait(false);
                if (result.Outcome == LookupOutcome.Unavailable) break; // not granted: the same answer for every hash
                lookups += 1;
                lookedUp.Add(hash);
                if (result.Outcome == LookupOutcome.Found && result.Row is not null)
                {
                    lock (_gate) Upsert(result.Row.PaymentHash is null ? result.Row with { PaymentHash = hash } : result.Row);
                }
                else
                {
                    absent.Add(hash);
                }
            }
        }

        HashSet<string> expected;
        HashSet<string> unknown;
        HashSet<string> deep;
        HashSet<string> closing;
        long? oldest = null;
        lock (_gate)
        {
            expected = new HashSet<string>(StringComparer.Ordinal);
            unknown = new HashSet<string>(StringComparer.Ordinal);
            deep = new HashSet<string>(StringComparer.Ordinal);
            closing = new HashSet<string>(StringComparer.Ordinal);
            foreach (var (hash, watch) in _watched)
            {
                if (absent.Contains(hash)) continue; // the wallet says it is not there: leaves the set below
                var known = _rows.TryGetValue(hash, out var row);
                if (known && IsTerminal(row!)) continue; // leaves the set at the end of this walk
                if (known && row!.CreatedAt is { } createdAt)
                {
                    oldest = oldest is { } o ? Math.Min(o, createdAt) : createdAt;
                }
                else
                {
                    // Never a window bound: one such row would otherwise drag every walk back
                    // to the start of the wallet's history.
                    unknown.Add(hash);
                    // Due to close, and no walk since its first one looked where this row is:
                    // the window below starts at the oldest row of known age, which may be newer.
                    var due = known && !watch.ClosingProven && ClosesAt(row!, watch) <= now;
                    if (due) closing.Add(hash);
                    if ((!watch.DeepWalked || due) && !lookedUp.Contains(hash)) deep.Add(hash);
                }
                expected.Add(hash);
            }
        }
        if (expected.Count == 0)
        {
            lock (_gate)
            {
                Prune(now, walkComplete: true, provenAbsent: absent, reached: lookedUp);
                _unreached = 0;
                _complete = true;
                _refreshedAt = _clock();
            }
            _logger.LogDebug("nwc.scan.memo watched=0 pages=0 lookups={Lookups}", lookups);
            return;
        }

        // Both ends of the window are padded: `from` against a wallet clock that lags, `until`
        // against one that runs ahead. A hash with no known creation time (no stored
        // row) gets the fallback window here and one unbounded walk below.
        var from = Math.Max(0, (oldest ?? now - (long)Window.TotalSeconds) - OverlapSeconds);
        var until = now + OverlapSeconds;
        var settled = await WalletScan.WalkAsync(_list, from, until, includeUnpaid: false, expected, MaxPagesPerView, CancellationToken.None).ConfigureAwait(false);
        var missing = expected.Where(hash => !settled.ByPaymentHash.ContainsKey(hash)).ToHashSet(StringComparer.Ordinal);
        var pages = settled.Pages;
        // A page that dropped a row which could be one of these hashes (no readable
        // payment_hash) proves as little about a hash it did not show as a walk cut short:
        // WalletScan.ReconcileAsync holds back "not_found" for both, and so does the memo.
        // Counted as complete, such a walk let Prune drop a pending hash past its expiry, and
        // the recovery pass then closed a paid invoice as unpaid for good.
        var truncated = settled.Truncated || settled.AbsenceUnproven;
        WalletWalk? unpaid = null;
        if (missing.Count > 0)
        {
            unpaid = await WalletScan.WalkAsync(_list, from, until, includeUnpaid: true, missing, MaxPagesPerView, CancellationToken.None).ConfigureAwait(false);
            missing.ExceptWith(unpaid.ByPaymentHash.Keys);
            pages += unpaid.Pages;
            truncated |= unpaid.Truncated || unpaid.AbsenceUnproven;
        }
        lock (_gate)
        {
            if (unpaid is not null) foreach (var row in unpaid.ByPaymentHash.Values) Learn(row, now);
            foreach (var row in settled.ByPaymentHash.Values) Upsert(row);
        }
        // The hashes this refresh asked the wallet about and got an answer for: shown by a walk,
        // answered by lookup_invoice, or covered by an uninterrupted unbounded walk.
        var reached = expected.Where(hash => !missing.Contains(hash)).ToHashSet(StringComparer.Ordinal);
        reached.UnionWith(lookedUp);

        // Whatever the bounded walk could not reach: the wallet's single-hash path when it is
        // granted (D3), else one unbounded targeted walk for a hash of unknown age (D4).
        if (missing.Count > 0 && _lookup is not null)
        {
            foreach (var hash in missing.Where(hash => !lookedUp.Contains(hash)).ToList())
            {
                var result = await _lookup(hash, CancellationToken.None).ConfigureAwait(false);
                if (result.Outcome == LookupOutcome.Unavailable) break; // not granted: the same answer for every hash
                lookups += 1;
                reached.Add(hash);
                if (result.Outcome == LookupOutcome.Found && result.Row is not null)
                {
                    lock (_gate) Upsert(result.Row.PaymentHash is null ? result.Row with { PaymentHash = hash } : result.Row);
                }
                else
                {
                    absent.Add(hash);
                }
                missing.Remove(hash);
            }
        }
        deep.IntersectWith(missing);
        DeepCursor? cursor;
        lock (_gate)
        {
            // A cursor whose hashes all turned up since (or left the set) is spent; one with
            // work left resumes, and hashes that joined after it started wait for their own.
            if (_deep is { } saved && !saved.Hashes.Overlaps(missing)) _deep = null;
            if (_deep is { } carried)
            {
                if (carried.Offset > 0 || carried.Unpaid) carried.Resumed = true;
                // Still on its first page, the walk starts over: no offset depends on the old
                // upper bound, so it takes this refresh's. A wallet may list a paid invoice by
                // the time it was paid (issue #210); a bound pinned before that payment would
                // leave it out of a walk that then counts as proof the hash is absent.
                else carried.Until = until;
            }
            if (_deep is null && deep.Count > 0) _deep = new DeepCursor { Hashes = new HashSet<string>(deep, StringComparer.Ordinal), Until = until };
            cursor = _deep;
        }
        if (cursor is not null)
        {
            var targets = cursor.Hashes.Where(hash => missing.Contains(hash) && !cursor.Seen.Contains(hash)).ToHashSet(StringComparer.Ordinal);
            var deepTruncated = false;
            var shown = new HashSet<string>(StringComparer.Ordinal);
            // Each answered page is kept as it arrives, with the cursor on that page: a later
            // failure resumes there (re-reading one page) instead of walking the history again.
            void Keep(IReadOnlyList<NwcTransaction> rows, int pageStart, bool unpaidView)
            {
                lock (_gate)
                {
                    foreach (var row in rows)
                    {
                        if (unpaidView) Learn(row, now);
                        else Upsert(row);
                        if (!cursor.Hashes.Contains(row.PaymentHash!)) continue;
                        cursor.Seen.Add(row.PaymentHash!);
                        shown.Add(row.PaymentHash!);
                    }
                    cursor.Offset = pageStart;
                }
            }
            if (!cursor.Unpaid && targets.Count > 0)
            {
                var walk = await WalletScan.WalkAsync(_list, null, cursor.Until, includeUnpaid: false, targets, MaxPagesPerView, CancellationToken.None,
                    cursor.Offset, (rows, pageStart) => Keep(rows, pageStart, unpaidView: false)).ConfigureAwait(false);
                pages += walk.Pages;
                deepTruncated |= walk.Truncated || walk.AbsenceUnproven;
                lock (_gate)
                {
                    cursor.Unpaid = true;
                    cursor.Offset = 0;
                }
                targets.ExceptWith(cursor.Seen);
            }
            if (targets.Count > 0)
            {
                var walk = await WalletScan.WalkAsync(_list, null, cursor.Until, includeUnpaid: true, targets, MaxPagesPerView, CancellationToken.None,
                    cursor.Offset, (rows, pageStart) => Keep(rows, pageStart, unpaidView: true)).ConfigureAwait(false);
                pages += walk.Pages;
                deepTruncated |= walk.Truncated || walk.AbsenceUnproven;
                targets.ExceptWith(cursor.Seen);
            }
            // Proven absent from the whole history only by one uninterrupted walk. A walk resumed
            // or cut short proves nothing about a hash it did not find: that hash stays watched
            // and unreached (so no expiry closes it), and keeps its walk for a fresh one next refresh.
            var proven = !deepTruncated && !cursor.Resumed;
            // Spent only now: a walk the relay failed threw above, and the next refresh resumes it.
            lock (_gate)
            {
                foreach (var hash in cursor.Hashes)
                {
                    if (!proven && targets.Contains(hash)) continue;
                    _watched.TryGetValue(hash, out var watch);
                    if (watch is not null) watch.DeepWalked = true;
                    // Proof for closing is this refresh's own answer: an uninterrupted walk, or a
                    // page of this refresh that showed the row. A page an earlier refresh read,
                    // before the walk was interrupted, says nothing about the row now.
                    if (!proven && !shown.Contains(hash)) continue;
                    reached.Add(hash);
                    if (watch is not null && closing.Contains(hash)) watch.ClosingProven = true;
                }
                _deep = null;
            }
            missing.ExceptWith(cursor.Hashes);
            if (proven) absent.UnionWith(targets);
            else missing.UnionWith(targets);
            truncated |= deepTruncated || (!proven && targets.Count > 0);
            // A hash that joined after a carried-over cursor started was not walked for at all:
            // it waits for its own walk next refresh, unreached until then.
            truncated |= deep.Any(hash => !cursor.Hashes.Contains(hash));
        }

        // What is still missing was either proven absent from the window by a complete walk (a
        // known pending row the wallet no longer lists — kept as the memo remembers it) or is
        // unreached behind a truncated walk (kept, pending, retried next refresh).
        var unreached = truncated ? missing.Count : 0;
        lock (_gate)
        {
            Prune(now, walkComplete: !truncated, provenAbsent: absent, reached);
            _unreached = unreached;
            _complete = unreached == 0;
            _refreshedAt = _clock();
        }
        if (unreached > 0)
        {
            _logger.LogWarning("nwc.scan.truncated unreached={Unreached} pages={Pages} (still watched; the next refresh retries)", unreached, pages);
        }
        _logger.LogDebug("nwc.scan.memo watched={Watched} from={From} pages={Pages} lookups={Lookups} complete={Complete}",
            expected.Count, from, pages, lookups, unreached == 0);
    }

    /// <summary>A row seen in an inclusive view: remembered, and a fresh pending one drives the cadence.</summary>
    private void Learn(NwcTransaction row, long now)
    {
        Upsert(row);
        if (!Settlement.IsSettled(row) && row.CreatedAt is { } createdAt && now - createdAt < FreshInvoiceSeconds && (row.ExpiresAt is null || row.ExpiresAt > now))
        {
            NoteMinted(createdAt); // a checkout in progress that another process (or this one, before a restart) minted
        }
    }

    /// <summary>
    /// Watched hashes leave the set when terminal, when proven absent, or — only after a
    /// complete walk — when the walk ran at or after their expiry plus grace and still showed
    /// them unpaid (a local clock alone never drops a watched invoice). A row of unknown age is
    /// in no window, so a complete window walk says nothing about it: it leaves on expiry only
    /// when this refresh reached it (<paramref name="reached"/>) or an unbounded walk at or
    /// after its expiry plus grace already did. Rows nobody watches are
    /// forgotten once untouched for <see cref="Window"/>, so a long-lived process does not grow
    /// with the wallet's history.
    /// </summary>
    private void Prune(long now, bool walkComplete, HashSet<string>? provenAbsent, HashSet<string> reached)
    {
        foreach (var (hash, watch) in _watched.ToList())
        {
            if (provenAbsent is not null && provenAbsent.Contains(hash) && !_rows.ContainsKey(hash))
            {
                _watched.Remove(hash);
                continue;
            }
            if (_rows.TryGetValue(hash, out var row))
            {
                if (IsTerminal(row))
                {
                    _watched.Remove(hash);
                }
                else if (walkComplete && ClosesAt(row, watch) <= now
                         && (row.CreatedAt is not null || watch.ClosingProven || reached.Contains(hash)))
                {
                    _watched.Remove(hash);
                }
            }
            else if (walkComplete && watch.WatchedAt + (long)Window.TotalSeconds <= now)
            {
                _watched.Remove(hash);
            }
        }
        var horizon = now - (long)Window.TotalSeconds;
        foreach (var hash in _rows.Keys.Where(hash => !_watched.ContainsKey(hash) && _touched.GetValueOrDefault(hash, long.MinValue) < horizon).ToList())
        {
            _rows.Remove(hash);
            _touched.Remove(hash);
            _settledAnnounced.Remove(hash);
        }
    }

    /// <summary>When a live row stops being walked for: its expiry plus grace, or <see cref="Window"/> after it was made (or first watched) when it has no expiry.</summary>
    private static long ClosesAt(NwcTransaction row, WatchEntry watch) => row.ExpiresAt is { } expiresAt
        ? expiresAt + ExpiryGraceSeconds
        : (row.CreatedAt ?? watch.WatchedAt) + (long)Window.TotalSeconds;

    private static bool IsTerminal(NwcTransaction row) =>
        Settlement.IsSettled(row) || Settlement.IsExpired(row) || Settlement.IsFailed(row);

    /// <summary>A live row with no wallet creation time: where it sits in the history is unknown.</summary>
    private static bool IsUnknownAge(NwcTransaction row) => row.CreatedAt is null && !IsTerminal(row);

    private void NoteMinted(long createdAt)
    {
        _newestMintedAt = _newestMintedAt is { } current ? Math.Max(current, createdAt) : createdAt;
    }

    private void Upsert(NwcTransaction transaction)
    {
        var hash = NwcNormalize.CanonicalHash(transaction.PaymentHash!);
        transaction = transaction with { PaymentHash = hash };
        if (_rows.TryGetValue(hash, out var existing))
        {
            if (Settlement.IsSettled(existing) && !Settlement.IsSettled(transaction))
            {
                return; // a settled fact is final
            }
            // A sparse row (a notification without created_at, a lookup without the invoice)
            // never erases what the memo already knows about the same hash.
            transaction = transaction with
            {
                Invoice = transaction.Invoice ?? existing.Invoice,
                AmountMsats = transaction.AmountMsats ?? existing.AmountMsats,
                CreatedAt = transaction.CreatedAt ?? existing.CreatedAt,
                ExpiresAt = transaction.ExpiresAt ?? existing.ExpiresAt,
                Description = transaction.Description ?? existing.Description,
                DescriptionHash = transaction.DescriptionHash ?? existing.DescriptionHash,
            };
        }
        _rows[hash] = transaction;
        _touched[hash] = _clock();
        // Only a watched hash is announced: BTCPay listens for the invoices it asked about, and
        // every other row on a page is somebody else's business.
        if (Settlement.IsSettled(transaction) && _watched.ContainsKey(hash) && _settledAnnounced.Add(hash))
        {
            _newlySettled.Enqueue(transaction);
        }
    }
}
