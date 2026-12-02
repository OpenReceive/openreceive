<?php

declare(strict_types=1);

namespace OpenReceive\Tests\Server;

use OpenReceive\Nwc\ReceiveNwcClient;
use OpenReceive\Server\Errors\WalletContractError;
use OpenReceive\Server\Service;
use PHPUnit\Framework\TestCase;

/** The order is bound to the invoice's payment hash, so the invoice must be for the order's amount. */
final class InvoiceAmountTest extends TestCase
{
    private function wallet(int $mintedMsats): ReceiveNwcClient
    {
        return new class ($mintedMsats) implements ReceiveNwcClient {
            public function __construct(private readonly int $mintedMsats) {}
            public function preflight(): array { return ['methods' => ['make_invoice', 'list_transactions'], 'encryption' => ['nip44_v2']]; }
            public function makeInvoice(array $request): array
            {
                return ['type' => 'incoming', 'invoice' => 'lnbc1openreceive', 'payment_hash' => str_repeat('a', 64),
                    'amount_msats' => $this->mintedMsats, 'created_at' => time(), 'expires_at' => time() + 900, 'state' => 'pending'];
            }
            public function listTransactions(array $request): array { return ['transactions' => []]; }
            public function subscribeNotifications(callable $handler, ?callable $onIdle = null): void {}
        };
    }

    public function testAnInvoiceForTheRequestedAmountIsUsed(): void
    {
        $checkout = (new Service($this->wallet(10_000_000), false, []))->createCheckout(['reference' => 'order-1', 'amount' => ['sats' => 10_000]]);
        self::assertSame(10_000_000, $checkout['amount_msats']);
    }

    public function testAnInvoiceForAnyOtherAmountIsRefused(): void
    {
        foreach ([1000, 9_999_000, 10_001_000] as $minted) {
            try {
                (new Service($this->wallet($minted), false, []))->createCheckout(['reference' => 'order-1', 'amount' => ['sats' => 10_000]]);
                self::fail("an invoice for {$minted} msats must be refused");
            } catch (WalletContractError $error) {
                self::assertSame(502, $error->status);
                self::assertSame('Error with the backing NWC wallet: it returned an invoice for a different amount.', $error->getMessage());
            }
        }
    }
}
