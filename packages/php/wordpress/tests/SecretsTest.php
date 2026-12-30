<?php
declare(strict_types=1);

use OpenReceive\WP\Secrets;
use PHPUnit\Framework\TestCase;

final class SecretsTest extends TestCase
{
    public static function setUpBeforeClass(): void
    {
        if (!defined('AUTH_KEY')) { define('AUTH_KEY', 'unit-test-auth-key'); }
        if (!defined('SECURE_AUTH_KEY')) { define('SECURE_AUTH_KEY', 'unit-test-secure-auth-key'); }
    }

    public function testEncryptionIsRandomizedAndTamperingFailsClosed(): void
    {
        $value = 'opaque-unit-test-value';
        $one = Secrets::encrypt($value);
        self::assertNotSame($one, Secrets::encrypt($value));
        self::assertStringNotContainsString($value, $one);
        self::assertSame($value, Secrets::decrypt($one));
        $bytes = base64_decode($one);
        $bytes[30] = chr(ord($bytes[30]) ^ 1);
        $this->expectException(RuntimeException::class);
        Secrets::decrypt(base64_encode($bytes));
    }

    /** What a saved code looks like after the site's keys (salts) changed: well-formed, and sealed under a key this site no longer has. */
    public static function sealedUnderOtherKeys(string $value): string
    {
        $nonce = random_bytes(SODIUM_CRYPTO_SECRETBOX_NONCEBYTES);
        $key = hash_hkdf('sha256', 'the-keys-before-they-changed', SODIUM_CRYPTO_SECRETBOX_KEYBYTES, 'openreceive-settings-v1');
        return base64_encode($nonce . sodium_crypto_secretbox($value, $nonce, $key));
    }

    public function testACodeSavedUnderOtherKeysIsNoCodeAndIsNamed(): void
    {
        $lost = self::sealedUnderOtherKeys('nostr+walletconnect://opaque-unit-test-value');
        $settings = ['nwc_uri' => $lost, 'lsc_uri_primary' => Secrets::encrypt('opaque-swap-value'), 'lsc_uri_backup' => 'not ciphertext'];

        $env = Secrets::environment($settings);
        self::assertSame('', $env['NWC_URI'], 'never the ciphertext, and never a throw');
        self::assertSame('opaque-swap-value', $env['LSC_URI_PRIMARY'], 'a code that can still be read is read');
        self::assertSame('', $env['LSC_URI_BACKUP']);
        self::assertSame(['NWC_URI', 'LSC_URI_BACKUP'], Secrets::unreadable($settings));
        self::assertSame([], Secrets::unreadable(['nwc_uri' => Secrets::encrypt('x'), 'lsc_uri_primary' => '']), 'an empty field is unset, not unreadable');

        $message = Secrets::unreadableMessage(['NWC_URI']);
        self::assertStringContainsString('The saved NWC_URI code can no longer be read', $message);
        self::assertStringContainsString('Enter the code again', $message);
        foreach ([$lost, AUTH_KEY, SECURE_AUTH_KEY, 'opaque-unit-test-value'] as $secret) { self::assertStringNotContainsString($secret, $message); }
    }

    /** Still closed: an unreadable code is never passed on as if it were the code. */
    public function testDecryptItselfStillRefusesACodeSealedUnderOtherKeys(): void
    {
        $this->expectExceptionMessage('cannot be decrypted');
        Secrets::decrypt(self::sealedUnderOtherKeys('opaque-unit-test-value'));
    }

    public function testOnlyAClearYesInWpConfigAllowsAWalletThatCanSpend(): void
    {
        // What the engine then reads: it takes 1, true and yes for yes, and nothing else.
        self::assertSame('1', Secrets::spendOverride(true));
        self::assertSame('0', Secrets::spendOverride(false));
        self::assertSame('1', Secrets::spendOverride(1));
        self::assertSame('0', Secrets::spendOverride(0));
        self::assertSame('yes', Secrets::spendOverride(' yes '));
        // define('OPENRECEIVE_ALLOW_SPEND_CAPABLE_NWC', 'false') is a non-empty string: it must not read as yes.
        foreach (['false', 'no', 'off', '0', ''] as $text) {
            self::assertSame($text, Secrets::spendOverride($text));
            self::assertNotContains(strtolower(Secrets::spendOverride($text)), ['1', 'true', 'yes']);
        }
        self::assertSame('0', Secrets::spendOverride(null));
        self::assertSame('0', Secrets::spendOverride(['yes']));
        self::assertSame('0', Secrets::spendOverride(1.0));
    }

    public function testBlankAndMalformedSettings(): void
    {
        self::assertSame('', Secrets::decrypt(Secrets::encrypt('')));
        $this->expectException(RuntimeException::class);
        Secrets::decrypt('not ciphertext');
    }
}
