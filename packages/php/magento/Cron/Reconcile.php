<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

namespace OpenReceive\Payment\Cron;

use Magento\Framework\App\ResourceConnection;
use OpenReceive\Payment\Model\Completion;
use OpenReceive\Payment\Model\Host;
use OpenReceive\Payment\Model\Logger;
use OpenReceive\Payment\Model\Runtime;

/**
 * Magento's cron, every minute: one gated reconcile pass, which invoices
 * the orders whose customer paid and left the pay page, then the order and
 * invoice emails that did not go out after a payment committed.
 */
class Reconcile
{
    /** @var Runtime */
    private Runtime $runtime;

    /** @var Host */
    private Host $host;

    /** @var ResourceConnection */
    private ResourceConnection $resource;

    /** @var Logger */
    private Logger $logger;

    /**
     * @param Runtime $runtime
     * @param Host $host
     * @param ResourceConnection $resource
     * @param Logger $logger
     */
    public function __construct(Runtime $runtime, Host $host, ResourceConnection $resource, Logger $logger)
    {
        $this->runtime = $runtime;
        $this->host = $host;
        $this->resource = $resource;
        $this->logger = $logger;
    }

    /**
     * One pass.
     *
     * @return void
     */
    public function execute(): void
    {
        try {
            $this->runtime->reconcile();
        } finally {
            $this->sendMissedEmails();
        }
        $this->runtime->recordCronRun();
    }

    /**
     * The emails of paid orders that did not get them after the payment committed.
     *
     * @return void
     */
    public function sendMissedEmails(): void
    {
        $ids = Completion::unsentEmails(
            $this->runtime->connection(),
            $this->resource->getTableName('sales_order'),
            $this->runtime->table(),
            time()
        );
        foreach ($ids as $id) {
            try {
                $order = $this->host->order((string) $id);
                if ($order !== null) {
                    $this->host->sendEmails($order);
                }
            } catch (\Throwable $error) {
                $this->logger->warning('Could not send the emails of order ' . $id . ': ' . $this->runtime->errorMessage($error));
            }
        }
    }
}
