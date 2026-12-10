<?php

declare(strict_types=1);

namespace OpenReceive\Storage;

/**
 * The one-time repair for attempts a scan closed without being able to see
 * their payment. Before 0.6.10 a wallet-timed scan window ended 60 seconds
 * after the invoice was made. A wallet that lists a paid invoice by the time
 * it was paid (Alby Hub) left a later payment out of every answer, and the
 * attempt was closed `expired`, reason `not_found_after_expiry`, with the money
 * in the wallet.
 *
 * The repair puts the newest of those attempts back to `pending` once per
 * database. The next pass asks the wallet again with the corrected window: a
 * paid attempt settles and fulfills, an unpaid one closes again. Requeueing
 * grants nothing by itself.
 *
 * SqlPaymentRepository implements it. A custom repository may; the reconciler
 * skips the repair for one that does not.
 */
interface AbsenceClosureRepair
{
    /** Whether the repair has already run on this database. */
    public function absenceClosuresRequeued(): bool;

    /**
     * Run the repair and record that it ran. Returns how many attempts went
     * back to pending; 0 when it had run before. Workers may call it at the
     * same time: each attempt goes back to pending once.
     */
    public function requeueAbsenceClosures(int $now): int;
}
