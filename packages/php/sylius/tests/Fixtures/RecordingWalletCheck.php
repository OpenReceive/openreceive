<?php

declare(strict_types=1);

namespace OpenReceive\SyliusPlugin\Tests\Fixtures;

use OpenReceive\SyliusPlugin\Gateway\WalletCheck;

/** The admin form's wallet check without a wallet: a code naming "spend" fails, as a spend-capable code would. */
final class RecordingWalletCheck extends WalletCheck
{
    /** @var list<string> */
    public static array $checked = [];

    public function problem(string $nwcUri): ?string
    {
        self::$checked[] = $nwcUri;
        return str_contains($nwcUri, 'spend') ? 'This NWC connection is NOT receive-only.' : null;
    }
}
