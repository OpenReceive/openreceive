<?php

declare(strict_types=1);

namespace OpenReceive\SyliusPlugin\Command;

use OpenReceive\SyliusPlugin\Gateway\GatewaySettings;
use Symfony\Component\Console\Event\ConsoleTerminateEvent;
use Symfony\Component\Console\Output\OutputInterface;

/**
 * Adds one line to the bundle's `openreceive:doctor`: which Sylius payment
 * method holds the codes the engine reads, or that none does and the
 * environment's apply. Never a value.
 */
final class DoctorMethodLine
{
    public function __construct(private readonly GatewaySettings $settings)
    {
    }

    public function __invoke(ConsoleTerminateEvent $event): void
    {
        if ($event->getCommand()?->getName() !== 'openreceive:doctor' || $event->getExitCode() !== 0) {
            return;
        }
        $event->getOutput()->writeln(self::line($this->settings), OutputInterface::OUTPUT_RAW);
    }

    public static function line(GatewaySettings $settings): string
    {
        try {
            $paying = $settings->payingMethod();
            $methods = $settings->methods();
        } catch (\Throwable) {
            return 'Sylius payment method: unknown (the database is not reachable)';
        }
        if ($paying !== null) {
            return sprintf('Sylius payment method: %s ("%s") holds the codes, encrypted', (string) $paying->getCode(), (string) $paying->getName());
        }
        if ($methods === []) {
            return 'Sylius payment method: none yet — run `bin/console openreceive:configure --nwc-uri=- < /path/to/code-file`';
        }
        return sprintf('Sylius payment method: %s exists but no enabled OpenReceive method has a wallet code; NWC_URI from the environment applies', (string) $methods[0]->getCode());
    }
}
