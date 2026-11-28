<?php

declare(strict_types=1);

namespace OpenReceive\SyliusPlugin\Command;

use Nyholm\Psr7\ServerRequest;
use OpenReceive\Symfony\EngineFactory;
use OpenReceive\SyliusPlugin\OpenReceive\Completion;
use OpenReceive\SyliusPlugin\OpenReceive\Host;
use Symfony\Component\Console\Attribute\AsCommand;
use Symfony\Component\Console\Command\Command;
use Symfony\Component\Console\Input\InputArgument;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Output\OutputInterface;

/**
 * `bin/console openreceive:test-invoice <order id>`: makes the Lightning
 * invoice for an order waiting for its OpenReceive payment, through the same
 * route its pay page uses, and prints it. The pay page shows this same
 * invoice afterwards.
 */
#[AsCommand(name: 'openreceive:test-invoice', description: 'Make the Lightning invoice for a Sylius order waiting for its OpenReceive payment, through the checkout\'s own route')]
final class TestInvoiceCommand extends Command
{
    public function __construct(
        private readonly EngineFactory $engine,
        private readonly Completion $completion,
        private readonly Host $host,
    ) {
        parent::__construct();
    }

    protected function configure(): void
    {
        $this->addArgument('order', InputArgument::REQUIRED, 'The id of a placed order whose payment method is Bitcoin Lightning (OpenReceive)');
    }

    protected function execute(InputInterface $input, OutputInterface $output): int
    {
        $reference = (string) $input->getArgument('order');
        $order = $this->completion->order($reference);
        $amount = $this->host->amountFor($reference);
        if ($order === null || $amount === null) {
            $output->writeln("<error>Order id {$reference} is not a placed order waiting for an OpenReceive payment.</error>");
            return Command::FAILURE;
        }
        $request = new ServerRequest('POST', 'http://localhost' . $this->engine->prefix() . '/checkouts', ['Content-Type' => 'application/json'], (string) json_encode(['reference' => $reference]), '1.1', ['REMOTE_ADDR' => '127.0.0.1']);
        $answer = $this->engine->engine()->psr15Handler()->handle($request);
        $body = json_decode((string) $answer->getBody(), true);
        $body = is_array($body) ? $body : [];
        if ($answer->getStatusCode() !== 201) {
            $output->writeln(sprintf('<error>%s (HTTP %d, request_id %s)</error>', $body['message'] ?? 'Checkout failed.', $answer->getStatusCode(), $body['request_id'] ?? 'none'));
            return Command::FAILURE;
        }
        $checkout = (array) ($body['checkout'] ?? []);
        $output->writeln('Invoice: ' . ($checkout['bolt11'] ?? '?'));
        $output->writeln('Payment hash: ' . ($checkout['payment_hash'] ?? '?'));
        $output->writeln(sprintf(
            '<info>Order #%s: %s sats for %s %s, expires %s UTC.</info>',
            (string) $order->getNumber(),
            number_format(intdiv((int) ($checkout['amount_msats'] ?? 0), 1000)),
            (string) $amount['value'],
            (string) $amount['currency'],
            gmdate('Y-m-d H:i', (int) ($checkout['expires_at'] ?? 0)),
        ));
        return Command::SUCCESS;
    }
}
