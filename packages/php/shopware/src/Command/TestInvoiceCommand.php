<?php

declare(strict_types=1);

namespace OpenReceive\Shopware\Command;

use OpenReceive\Shopware\OpenReceive\Endpoint;
use OpenReceive\Shopware\OpenReceive\Host;
use OpenReceive\Shopware\OpenReceive\Orders;
use OpenReceive\Shopware\OpenReceive\Runtime;
use Symfony\Component\Console\Attribute\AsCommand;
use Symfony\Component\Console\Command\Command;
use Symfony\Component\Console\Input\InputArgument;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Output\OutputInterface;

/**
 * Makes the Lightning invoice for an order that waits for its Bitcoin
 * Lightning payment, through the checkout's own route (POST
 * /openreceive/checkouts), and prints the pay page that shows it.
 */
#[AsCommand(name: 'openreceive:test-invoice', description: 'Make the Lightning invoice for an order waiting for its Bitcoin Lightning payment')]
final class TestInvoiceCommand extends Command
{
    public function __construct(
        private readonly Runtime $runtime,
        private readonly Endpoint $endpoint,
        private readonly Host $host,
    ) {
        parent::__construct();
    }

    protected function configure(): void
    {
        $this->addArgument('order', InputArgument::REQUIRED, 'The order number (or id) of an order waiting for its Bitcoin Lightning payment');
    }

    protected function execute(InputInterface $input, OutputInterface $output): int
    {
        $given = (string) $input->getArgument('order');
        $orders = $this->runtime->orders();
        $id = $orders->idOf($given);
        $order = $id === null ? null : $orders->find($id);
        if ($order === null || !Orders::mintable($order)) {
            $output->writeln("<error>Order {$given} does not wait for a Bitcoin Lightning payment. Pass its order number.</error>");

            return Command::FAILURE;
        }
        $answer = $this->endpoint->console('POST', '/checkouts', ['reference' => $order['id']]);
        $body = $answer['body'];
        if ($answer['status'] !== 200 && $answer['status'] !== 201) {
            $output->writeln(sprintf(
                '<error>%s (HTTP %d, request_id %s)</error>',
                (string) ($body['message'] ?? 'Checkout failed.'),
                $answer['status'],
                (string) ($body['request_id'] ?? 'none'),
            ));

            return Command::FAILURE;
        }
        $checkout = is_array($body['checkout'] ?? null) ? $body['checkout'] : [];
        $amount = $this->host->amountFor($order['id']);
        $output->writeln('Invoice: ' . (string) ($checkout['bolt11'] ?? ''));
        $output->writeln('Payment hash: ' . (string) ($checkout['payment_hash'] ?? ''));
        try {
            $output->writeln('Pay page (it shows the checkout for this same invoice): ' . $this->runtime->payUrl($order));
        } catch (\Throwable $error) {
            $output->writeln('Pay page: ' . $this->runtime->errorMessage($error));
        }
        $output->writeln(sprintf(
            '<info>Order %s: %s sats for %s %s, expires %s UTC.</info>',
            $order['number'],
            number_format(intdiv((int) ($checkout['amount_msats'] ?? 0), 1000)),
            $amount['value'] ?? '?',
            $amount['currency'] ?? '',
            gmdate('Y-m-d H:i', (int) ($checkout['expires_at'] ?? 0)),
        ));

        return Command::SUCCESS;
    }
}
