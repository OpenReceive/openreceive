<?php

declare(strict_types=1);

namespace OpenReceive\Symfony\Tests\Fixtures;

use OpenReceive\Nwc\ReceiveNwcClient;
use OpenReceive\Nwc\WalletUnavailableError;

/** A wallet whose relay does not answer: every call fails the way a relay timeout does. */
final class UnreachableWallet implements ReceiveNwcClient
{
    public int $preflights = 0;

    public function preflight(): array
    {
        $this->preflights++;
        throw new WalletUnavailableError('NWC request could not complete within its total relay budget.');
    }

    public function makeInvoice(array $request): array
    {
        throw new WalletUnavailableError();
    }

    public function listTransactions(array $request): array
    {
        throw new WalletUnavailableError();
    }

    public function subscribeNotifications(callable $handler, ?callable $onIdle = null): void
    {
        throw new WalletUnavailableError();
    }
}
