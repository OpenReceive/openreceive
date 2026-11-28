<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

namespace OpenReceive\Payment\Plugin;

use Magento\Framework\App\ResourceConnection;
use Magento\Sales\Model\CronJob\CleanExpiredOrders;
use OpenReceive\Payment\Model\Completion;
use OpenReceive\Payment\Model\Logger;
use OpenReceive\Payment\Model\Runtime;

/**
 * Magento's cron cancels pending_payment orders whose updated_at is older
 * than "Pending Payment Order Lifetime" (480 minutes by default). Before it
 * runs, one reconcile pass records what the wallet received, then every
 * order of this method with an attempt the wallet has not yet proven unpaid
 * gets a fresh updated_at, so the cleanup skips it this time. An attempt
 * stays pending until a wallet scan after its invoice's expiry plus the
 * grace window closes it; once all of an order's attempts are closed, the
 * cleanup cancels it as usual. A payment can therefore never settle on an
 * order Magento canceled on its own. One the merchant canceled by hand is
 * left canceled, with the payment recorded as a comment (Host::onPaid).
 */
class KeepPayableOrders
{
    /** @var Runtime */
    private Runtime $runtime;

    /** @var ResourceConnection */
    private ResourceConnection $resource;

    /** @var Logger */
    private Logger $logger;

    /**
     * @param Runtime $runtime
     * @param ResourceConnection $resource
     * @param Logger $logger
     */
    public function __construct(Runtime $runtime, ResourceConnection $resource, Logger $logger)
    {
        $this->runtime = $runtime;
        $this->resource = $resource;
        $this->logger = $logger;
    }

    /**
     * Keeps the still-payable orders out of this cleanup run.
     *
     * @param CleanExpiredOrders $subject
     * @return void
     */
    public function beforeExecute(CleanExpiredOrders $subject): void
    {
        try {
            $this->runtime->reconcile();
        } catch (\Throwable $error) {
            // A failed scan proves nothing unpaid: the pending attempts keep their orders below.
            $this->logger->warning('Reconcile before the pending-order cleanup failed: ' . $this->runtime->errorMessage($error));
        }
        $orders = $this->resource->getTableName('sales_order');
        $connection = $this->runtime->connection();
        $ids = Completion::stillPayable(
            $connection,
            $orders,
            $this->resource->getTableName('sales_order_payment'),
            $this->runtime->table()
        );
        foreach (array_chunk($ids, 500) as $chunk) {
            $connection->execute(
                'UPDATE ' . $orders . ' SET updated_at = CURRENT_TIMESTAMP WHERE entity_id IN ('
                . implode(', ', array_fill(0, count($chunk), '?')) . ')',
                $chunk
            );
        }
    }
}
