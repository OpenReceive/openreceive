<?php

declare(strict_types=1);

namespace OpenReceive\SyliusPlugin\Gateway;

use OpenReceive\Nwc\Errors;
use OpenReceive\Nwc\NostrPhpNwcReceiveClient;
use OpenReceive\Nwc\ReceiveNwcClient;
use OpenReceive\Server\Service;

/**
 * The receive-only preflight for a code the admin is about to save: the
 * wallet must answer, make invoices, list its transactions, and advertise no
 * spend method. A code is saved only after it passed, so a typo or a
 * spend-capable code shows on the settings form, not at a customer's
 * checkout.
 *
 * The bundle's `openreceive.wallet_client` seam, when set (tests), stands in
 * for every wallet.
 */
class WalletCheck
{
    public function __construct(
        private readonly ?ReceiveNwcClient $walletOverride = null,
        private readonly bool $allowSpendCapableWallet = false,
    ) {
    }

    /** null when the wallet passed; otherwise the reason, with any code redacted. */
    public function problem(string $nwcUri): ?string
    {
        try {
            // No price feed and no swap providers: only the wallet is checked.
            // The environment still carries OPENRECEIVE_ALLOW_SPEND_CAPABLE_NWC.
            new Service($this->walletOverride ?? new NostrPhpNwcReceiveClient($nwcUri), false, [], ['USD'], null, $this->allowSpendCapableWallet, Service::processEnvironment());
            return null;
        } catch (\Throwable $error) {
            $message = str_replace($nwcUri, '[REDACTED]', $error->getMessage());
            return Errors::redactErrorText($message);
        }
    }
}
