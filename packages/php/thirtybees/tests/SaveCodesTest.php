<?php

declare(strict_types=1);

namespace OpenReceiveThirtyBees\Tests;

use OpenReceiveThirtyBees\Codes;
use OpenReceiveThirtyBees\Runtime;
use PHPUnit\Framework\TestCase;

require_once __DIR__ . '/Fixtures/shop.php';

if (!defined('_COOKIE_KEY_')) {
    define('_COOKIE_KEY_', 'this-shops-own-secret');
}

/**
 * Saving the codes, from the settings page or the command line.
 *
 * A saved code is encrypted under the shop's own secret. When that secret changes
 * (a restore onto a new install, a copied database), the saved codes can no
 * longer be read, and the way out is to save them again: so an unreadable
 * saved code must never be what stops a save. A swap provider code that is
 * not one is refused before anything is written, since the engine does not
 * start on it.
 */
final class SaveCodesTest extends TestCase
{
    private const WALLET = 'nostr+walletconnect://' . 'abababababababababababababababababababababababababababababababab' . '?relay=wss%3A%2F%2Frelay.example&secret=' . 'cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd';

    private const SWAP = 'lightning+swapconnect://swaps.example/v1?key=key-one&secret=secret-one';

    protected function setUp(): void
    {
        \ShopFixture::reset();
    }

    private static function underAnotherKey(): string
    {
        return Codes::seal('nostr+walletconnect://another', 'another-shops-secret');
    }

    public function testASavedWalletCodeTheKeyNoLongerDecryptsDoesNotStopSavingANewOne(): void
    {
        \ShopFixture::$configuration = [
            Runtime::CODE_SETTINGS['nwc_uri'] => self::underAnotherKey(),
            Runtime::CODE_SETTINGS['lsc_uri_primary'] => Codes::seal(self::SWAP, _COOKIE_KEY_),
        ];

        $saved = Runtime::savedCodes();
        $this->assertSame(['nwc_uri' => null, 'lsc_uri_primary' => self::SWAP], $saved);

        $env = Runtime::checkEnvironment(
            Runtime::givenCodes(['nwc_uri' => '  ' . self::WALLET . "\n", 'lsc_uri_primary' => '']),
            $saved,
            ['NWC_URI' => 'from-the-process', 'LSC_URI_BACKUP' => 'from-the-process', 'OPENRECEIVE_SCAN_INTERVAL_SECONDS' => '9'],
        );

        $this->assertSame(self::WALLET, $env['NWC_URI'], 'the wallet check runs on the code being saved');
        $this->assertSame(self::SWAP, $env['LSC_URI_PRIMARY'], 'with the swap code that stays saved');
        $this->assertArrayNotHasKey('LSC_URI_BACKUP', $env);
        $this->assertSame('9', $env['OPENRECEIVE_SCAN_INTERVAL_SECONDS']);
    }

    public function testAnUnreadableSwapCodeIsLeftOutOfTheWalletCheck(): void
    {
        \ShopFixture::$configuration = [
            Runtime::CODE_SETTINGS['nwc_uri'] => self::underAnotherKey(),
            Runtime::CODE_SETTINGS['lsc_uri_primary'] => self::underAnotherKey(),
        ];

        $env = Runtime::checkEnvironment(Runtime::givenCodes(['nwc_uri' => self::WALLET]), Runtime::savedCodes(), []);

        $this->assertSame(['NWC_URI' => self::WALLET, 'LSC_URI_PRIMARY' => ''], $env);
    }

    public function testCheckoutStillRefusesToRunOnACodeItCannotRead(): void
    {
        \ShopFixture::$configuration = [
            Runtime::CODE_SETTINGS['nwc_uri'] => Codes::seal(self::WALLET, _COOKIE_KEY_),
            Runtime::CODE_SETTINGS['lsc_uri_primary'] => self::underAnotherKey(),
        ];

        $this->assertFalse(Runtime::ready());
        $this->expectException(\RuntimeException::class);
        $this->expectExceptionMessage('The saved LSC_URI_PRIMARY cannot be decrypted with this shop\'s key. Save the code again.');
        Runtime::codes();
    }

    public function testASwapCodeThatIsNotOneIsRefusedBeforeAnythingIsSaved(): void
    {
        $before = \ShopFixture::$configuration = [Runtime::CODE_SETTINGS['nwc_uri'] => Codes::seal(self::WALLET, _COOKIE_KEY_)];
        $refused = [
            'lsc://swaps.example/v1?key=key-one&secret=secret-one',
            'https://swaps.example/v1?key=key-one&secret=secret-one',
            'lightning+swapconnect://swaps.example/v1?key=key-one',
            'key-one:secret-one',
        ];
        foreach ($refused as $code) {
            try {
                Runtime::saveCodes(['nwc_uri' => '', 'lsc_uri_primary' => $code]);
                $this->fail('Saved a swap provider code the engine cannot read.');
            } catch (\InvalidArgumentException $error) {
                $this->assertStringStartsWith('LSC_URI_PRIMARY is not a swap provider code: ', $error->getMessage());
                $this->assertStringNotContainsString('secret-one', $error->getMessage());
            }
            $this->assertSame($before, \ShopFixture::$configuration);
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
