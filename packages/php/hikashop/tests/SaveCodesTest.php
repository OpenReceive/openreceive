<?php

declare(strict_types=1);

namespace OpenReceiveHikaShop\Tests;

use OpenReceiveHikaShop\Runtime;
use PHPUnit\Framework\TestCase;

/**
 * Saving the codes, from the payment method's settings page or the console
 * command.
 *
 * A saved code is encrypted under the site's own secret. When that secret
 * changes (a restore onto a new install, a copied database), the saved codes
 * can no longer be read, and the way out is to save them again: so an
 * unreadable saved code must never be what stops a save. A swap provider
 * code that is not one is refused before anything is written, since the
 * engine does not start on it.
 */
final class SaveCodesTest extends TestCase
{
    private const WALLET = 'nostr+walletconnect://' . 'abababababababababababababababababababababababababababababababab' . '?relay=wss%3A%2F%2Frelay.example&secret=' . 'cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd';

    private const SWAP = 'lightning+swapconnect://swaps.example/v1?key=key-one&secret=secret-one';

    public function testASavedWalletCodeTheSecretNoLongerDecryptsDoesNotStopSavingANewOne(): void
    {
        // What savedCodes() answers for a wallet code sealed under another secret: null.
        $env = Runtime::checkEnvironment(
            Runtime::givenCodes(['nwc_uri' => '  ' . self::WALLET . "\n", 'lsc_uri_primary' => '']),
            ['nwc_uri' => null, 'lsc_uri_primary' => self::SWAP],
            ['NWC_URI' => 'from-the-process', 'LSC_URI_BACKUP' => 'from-the-process', 'OPENRECEIVE_SCAN_INTERVAL_SECONDS' => '9'],
        );

        $this->assertSame(self::WALLET, $env['NWC_URI'], 'the wallet check runs on the code being saved');
        $this->assertSame(self::SWAP, $env['LSC_URI_PRIMARY'], 'with the swap code that stays saved');
        $this->assertArrayNotHasKey('LSC_URI_BACKUP', $env);
        $this->assertSame('9', $env['OPENRECEIVE_SCAN_INTERVAL_SECONDS']);
    }

    public function testAnUnreadableSwapCodeIsLeftOutOfTheWalletCheck(): void
    {
        $env = Runtime::checkEnvironment(Runtime::givenCodes(['nwc_uri' => self::WALLET]), ['nwc_uri' => null, 'lsc_uri_primary' => null], []);

        $this->assertSame(['NWC_URI' => self::WALLET, 'LSC_URI_PRIMARY' => ''], $env);
    }

    public function testASwapCodeThatIsNotOneIsRefusedBeforeAnythingIsSaved(): void
    {
        $refused = [
            'lsc://swaps.example/v1?key=key-one&secret=secret-one',
            'https://swaps.example/v1?key=key-one&secret=secret-one',
            'lightning+swapconnect://swaps.example/v1?key=key-one',
            'key-one:secret-one',
        ];
        foreach ($refused as $code) {
            try {
                // Joomla is not running here: reaching its database would be another error.
                Runtime::saveCodes(['nwc_uri' => '', 'lsc_uri_primary' => $code]);
                $this->fail('Saved a swap provider code the engine cannot read.');
            } catch (\InvalidArgumentException $error) {
                $this->assertStringStartsWith('LSC_URI_PRIMARY is not a swap provider code: ', $error->getMessage());
                $this->assertStringNotContainsString('secret-one', $error->getMessage());
            }
        }
    }

    public function testAWellFormedSwapCodePassesAndABlankCodeKeepsTheSavedOne(): void
    {
        $this->assertSame(
            ['lsc_uri_primary' => self::SWAP],
            Runtime::givenCodes(['nwc_uri' => ' ', 'lsc_uri_primary' => ' ' . self::SWAP . "\n", 'another' => 'x']),
        );
        $this->assertSame([], Runtime::givenCodes(['nwc_uri' => '', 'lsc_uri_primary' => '']));
    }
}
