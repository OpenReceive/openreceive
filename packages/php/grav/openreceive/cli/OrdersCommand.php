<?php

declare(strict_types=1);

namespace Grav\Plugin\Console;

use Grav\Console\ConsoleCommand;
use OpenReceiveGrav\Offer;
use OpenReceiveGrav\Runtime;
use Symfony\Component\Console\Input\InputOption;

/** bin/plugin openreceive orders */
class OrdersCommand extends ConsoleCommand
{
    protected function configure(): void
    {
        $this->setName('orders')
            ->setDescription('Lists the newest orders')
            ->addOption('all', 'a', InputOption::VALUE_NONE, 'Also those nobody paid')
            ->addOption('limit', 'l', InputOption::VALUE_REQUIRED, 'How many', '50');
    }

    protected function serve(): int
    {
        $this->initializePlugins();
        $rows = [];
        foreach (Runtime::orders()->latest(max(1, (int) $this->input->getOption('limit')), $this->input->getOption('all') ? null : 'paid') as $order) {
            $rows[] = [$order['reference'], $order['status'], gmdate('Y-m-d H:i', (int) ($order['paid_at'] ?? $order['created_at'])), $order['name'], Offer::price($order['price'], $order['currency']), $order['page'], $order['username'] ?? ''];
        }
        $this->getIO()->table(['Order', 'Status', 'Time (UTC)', 'For', 'Price', 'Page', 'Account'], $rows);
        return 0;
    }
}
