<?php

declare(strict_types=1);

namespace OpenReceive\Symfony;

/**
 * Optional seam: work `openreceive:reconcile` runs after each pass. An app
 * whose fulfillment can lag a settled payment (an order state that a guard
 * held back, a completion that failed after commit) finishes it here, so the
 * cron line that settles payments also completes their orders.
 *
 * Services implementing it are tagged `openreceive.settlement_repair`
 * automatically when autoconfigured; tag them by hand otherwise.
 */
interface SettlementRepair
{
    public const TAG = 'openreceive.settlement_repair';

    /** Completes what settled but did not reach the app's own records. A throw fails the command. */
    public function repair(): void;
}
