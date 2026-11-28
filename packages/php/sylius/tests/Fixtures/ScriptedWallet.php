<?php

declare(strict_types=1);

namespace OpenReceive\SyliusPlugin\Tests\Fixtures;

use OpenReceive\Nwc\ReceiveNwcClient;
use OpenReceive\Testing\FakeWallet;

/** The engine's FakeWallet, advertising the methods a test names: a spend-capable or a non-invoicing wallet. */
final class ScriptedWallet implements ReceiveNwcClient
{
    private FakeWallet $inner;

    /** @param list<string> $methods */
    public function __construct(private readonly array $methods)
    {
        $this->inner = new FakeWallet();
    }

    public function preflight(): array
    {
        return ['methods' => $this->methods] + $this->inner->preflight();
    }

    public function makeInvoice(array $request): array
    {
        return $this->inner->makeInvoice($request);
    }

    public function listTransactions(array $request): array
    {
        return $this->inner->listTransactions($request);
    }

    public function subscribeNotifications(callable $handler, ?callable $onIdle = null): void
    {
        $this->inner->subscribeNotifications($handler, $onIdle);
    }
}
