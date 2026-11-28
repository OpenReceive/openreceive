<?php

declare(strict_types=1);

namespace OpenReceive\Symfony\Command;

use OpenReceive\Server\Notifications;
use OpenReceive\Symfony\EngineFactory;
use Symfony\Component\Console\Attribute\AsCommand;
use Symfony\Component\Console\Command\Command;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Input\InputOption;
use Symfony\Component\Console\Output\OutputInterface;

/**
 * `bin/console openreceive:notifications`: the OPTIONAL long-lived worker, an
 * NWC-02 `payment_received` listener plus a periodic reconcile pass every
 * OPENRECEIVE_NOTIFICATIONS_RECONCILE_INTERVAL_SECONDS (default 15). One per
 * deployment, not per web instance; the web processes never start a timer.
 */
#[AsCommand(name: 'openreceive:notifications', description: 'Optional worker: listen for NWC-02 payment notifications and reconcile periodically (long-running)')]
final class NotificationsCommand extends Command
{
    public function __construct(private readonly EngineFactory $factory)
    {
        parent::__construct();
    }

    protected function configure(): void
    {
        $this->addOption('iterations', null, InputOption::VALUE_REQUIRED, 'Stop after this many subscription attempts (tests); unlimited by default');
    }

    protected function execute(InputInterface $input, OutputInterface $output): int
    {
        $env = $this->factory->environment();
        $interval = Notifications::intervalFromEnvironment($env);
        $output->writeln("openreceive:notifications listening for NWC-02 payment_received and reconciling every {$interval}s. "
            . 'Notifications are authenticated wallet data; the periodic pass covers notifications missed while this worker was down.');

        $worker = $this->factory->engine()->notificationsWorker($env);
        $limit = $input->getOption('iterations');
        $remaining = is_numeric($limit) ? (int) $limit : null;
        if (function_exists('pcntl_async_signals')) {
            pcntl_async_signals(true);
            foreach ([SIGINT, SIGTERM] as $signal) {
                pcntl_signal($signal, static function () use ($worker): void {
                    $worker->stop();
                });
            }
        }
        $worker->run($remaining === null ? null : static function () use (&$remaining): bool {
            return $remaining-- > 0;
        });
        return Command::SUCCESS;
    }
}
