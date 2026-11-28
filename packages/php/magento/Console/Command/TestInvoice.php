<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

namespace OpenReceive\Payment\Console\Command;

use Magento\Sales\Model\Order;
use OpenReceive\Payment\Model\Endpoint;
use OpenReceive\Payment\Model\Host;
use OpenReceive\Payment\Model\Runtime;
use Symfony\Component\Console\Command\Command;
use Symfony\Component\Console\Input\InputArgument;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Output\OutputInterface;

/**
 * `bin/magento openreceive:test-invoice <order id>`: makes a Lightning
 * invoice for an order waiting for its OpenReceive payment, through the
 * same route its pay page uses, and prints the pay page's link.
 */
class TestInvoice extends Command
{
    /** @var Runtime */
    private Runtime $runtime;

    /** @var Endpoint */
    private Endpoint $endpoint;

    /** @var Host */
    private Host $host;

    /**
     * @param Runtime $runtime
     * @param Endpoint $endpoint
     * @param Host $host
     */
    public function __construct(Runtime $runtime, Endpoint $endpoint, Host $host)
    {
        $this->runtime = $runtime;
        $this->endpoint = $endpoint;
        $this->host = $host;
        parent::__construct();
    }

    /**
     * @inheritDoc
     */
    protected function configure(): void
    {
        $this->setName('openreceive:test-invoice');
        $this->setDescription('Make a Lightning invoice for an order waiting for its OpenReceive payment, through the pay page\'s own route');
        $this->addArgument('order', InputArgument::REQUIRED, 'The entity id of an order waiting for its OpenReceive payment');
    }

    /**
     * @inheritDoc
     */
    protected function execute(InputInterface $input, OutputInterface $output): int
    {
        $id = (string) $input->getArgument('order');
        $order = $this->host->order($id);
        if ($order === null || $order->getState() !== Order::STATE_PENDING_PAYMENT) {
            $output->writeln("<error>Order {$id} is not an order waiting for its OpenReceive payment. Pass its entity id (the order_id in its admin URL).</error>");
            return Command::FAILURE;
        }
        $answer = $this->endpoint->handle(
            'POST',
            '/checkouts',
            ['Content-Type' => 'application/json'],
            (string) json_encode(['reference' => (string) $order->getEntityId()]),
            ['REMOTE_ADDR' => '127.0.0.1'],
            null,
        );
        $body = json_decode($answer['body'], true) ?: [];
        if ($answer['status'] !== 201) {
            $output->writeln(sprintf(
                '<error>%s (HTTP %d, request_id %s)</error>',
                $body['message'] ?? 'Checkout failed.',
                $answer['status'],
                $body['request_id'] ?? 'none'
            ));
            return Command::FAILURE;
        }
        $checkout = $body['checkout'];
        $amount = $this->host->amountFor((string) $order->getEntityId());
        $output->writeln('Invoice: ' . $checkout['bolt11']);
        $output->writeln('Payment hash: ' . $checkout['payment_hash']);
        $output->writeln('Pay page (it shows the checkout for this same invoice): ' . $this->runtime->payUrl($order));
        $output->writeln(sprintf(
            '<info>Order #%s: %s sats for %s %s, expires %s UTC.</info>',
            $order->getIncrementId(),
            number_format(intdiv((int) $checkout['amount_msats'], 1000)),
            $amount['value'] ?? '?',
            $amount['currency'] ?? '',
            gmdate('Y-m-d H:i', (int) $checkout['expires_at'])
        ));
        return Command::SUCCESS;
    }
}
