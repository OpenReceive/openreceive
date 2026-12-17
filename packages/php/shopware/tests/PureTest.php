<?php

declare(strict_types=1);

namespace OpenReceive\Shopware\Tests;

use OpenReceive\Shopware\OpenReceive\Amounts;
use OpenReceive\Shopware\OpenReceive\CodeGuard;
use OpenReceive\Shopware\OpenReceive\CodeRejected;
use OpenReceive\Shopware\OpenReceive\Codes;
use OpenReceive\Shopware\OpenReceive\ReturnUrl;
use OpenReceive\Shopware\OpenReceive\Settings;
use PHPUnit\Framework\TestCase;

/** The plugin's pure parts: sealed codes, the code guard, amounts, the return URL. */
final class PureTest extends TestCase
{
    private const SECRET = 'test-app-secret';
    private const CODE = 'nostr+walletconnect://not-a-real-code?relay=wss%3A%2F%2Frelay.invalid&secret=00';

    public function testCodesOpenOnlyUnderTheirOwnSecret(): void
    {
        $sealed = Codes::seal(self::CODE, self::SECRET);
        self::assertTrue(Codes::isSealed($sealed));
        self::assertStringNotContainsString('walletconnect', $sealed);
        self::assertSame(self::CODE, Codes::open($sealed, self::SECRET));
        self::assertNull(Codes::open($sealed, 'another-secret'));
        self::assertNull(Codes::open(self::CODE, self::SECRET), 'a plain value is not sealed');
        self::assertNotSame($sealed, Codes::seal(self::CODE, self::SECRET), 'a fresh nonce every time');
        $this->expectException(\RuntimeException::class);
        Codes::seal(self::CODE, ' ');
    }

    public function testANewWalletCodeIsCheckedThenSealed(): void
    {
        $checked = [];
        $guard = new CodeGuard(self::SECRET, static function (string $code) use (&$checked): void {
            $checked[] = $code;
        });
        $stored = $guard->store(Settings::NWC_KEY, '  ' . self::CODE . "\n", null);
        self::assertSame([self::CODE], $checked);
        self::assertSame(self::CODE, Codes::open((string) $stored, self::SECRET));

        // The config page sends the stored value back unchanged: no second wallet check.
        self::assertSame($stored, $guard->store(Settings::NWC_KEY, $stored, null));
        self::assertCount(1, $checked);
        self::assertNull($guard->store(Settings::NWC_KEY, '', null), 'clearing the field removes the code');
        self::assertNull($guard->store(Settings::NWC_KEY, null, null));
    }

    public function testARefusedWalletCodeIsNotSavedAndNeverQuoted(): void
    {
        $guard = new CodeGuard(self::SECRET, static function (string $code): void {
            throw new \RuntimeException('the wallet advertises pay_invoice for ' . $code);
        });
        try {
            $guard->store(Settings::NWC_KEY, self::CODE, null);
            self::fail('a spend-capable code was saved');
        } catch (CodeRejected $error) {
            self::assertStringContainsString('Nothing was saved', $error->getMessage());
            self::assertStringNotContainsString('not-a-real-code', $error->getMessage());
            self::assertSame(400, $error->getStatusCode());
        }
    }

    public function testCodesHoldForEverySalesChannel(): void
    {
        $guard = new CodeGuard(self::SECRET, static function (): void {
        });
        $this->expectException(CodeRejected::class);
        $guard->store(Settings::NWC_KEY, self::CODE, '98432def39fc4624b33213a56b8c944d');
    }

    public function testACodeSealedUnderAnotherSecretIsRefused(): void
    {
        $guard = new CodeGuard(self::SECRET, static function (): void {
        });
        $this->expectException(CodeRejected::class);
        $guard->store(Settings::NWC_KEY, Codes::seal(self::CODE, 'old-secret'), null);
    }

    public function testASwapCodeIsParsedNotSentToTheWallet(): void
    {
        $guard = new CodeGuard(self::SECRET, static function (): void {
            throw new \LogicException('a swap code never reaches the wallet check');
        });
        $lsc = 'lightning+swapconnect://ff.example/?key=test-key&secret=test-secret';
        self::assertSame($lsc, Codes::open((string) $guard->store(Settings::DOMAIN . 'lscUriPrimary', $lsc, null), self::SECRET));
        $this->expectException(CodeRejected::class);
        $guard->store(Settings::DOMAIN . 'lscUriBackup', 'https://not-a-swap-code.invalid', null);
    }

    public function testAmountsKeepShopwaresOwnDigits(): void
    {
        self::assertSame('23.99', Amounts::totalPrice('{"totalPrice":23.99}', 2));
        self::assertSame('10.00', Amounts::totalPrice('{"totalPrice":10}', 2));
        self::assertSame('0.30', Amounts::totalPrice('{"totalPrice":0.3}', 2));
        self::assertSame('1500', Amounts::totalPrice('{"totalPrice":1500.0}', 0));
        self::assertSame('19.999', Amounts::totalPrice('{"totalPrice":19.999}', 3));
        self::assertSame('1234567.89', Amounts::totalPrice('{"unitPrice":1,"totalPrice":1234567.89,"calculatedTaxes":[{"price":5.5}]}', 2));
        self::assertNull(Amounts::totalPrice('{"unitPrice":1}', 2));
        self::assertNull(Amounts::totalPrice('not json', 2));
        self::assertTrue(Amounts::isPositive('0.01'));
        self::assertFalse(Amounts::isPositive('0.00'));
    }

    public function testTheReturnUrlIsFollowedOnlyToThisShopBeforeItExpires(): void
    {
        $now = 1_800_000_000;
        $token = static fn (int $exp): string => 'eyJhbGciOiJIUzI1NiJ9.' . rtrim(strtr(base64_encode((string) json_encode(['exp' => $exp])), '+/', '-_'), '=') . '.c2ln';
        $shop = 'https://shop.example/en';
        $url = static fn (string $base, int $exp): string => $base . '/payment/finalize-transaction?_sw_payment_token=' . $token($exp);

        self::assertSame($url('https://shop.example', $now + 600), ReturnUrl::accept($url('https://shop.example', $now + 600), $shop, $now));
        self::assertNull(ReturnUrl::accept($url('https://shop.example', $now + 10), $shop, $now), 'about to expire');
        self::assertNull(ReturnUrl::accept($url('https://elsewhere.example', $now + 600), $shop, $now), 'another host');
        self::assertNull(ReturnUrl::accept($url('http://shop.example', $now + 600), $shop, $now), 'another scheme');
        self::assertNull(ReturnUrl::accept($url('https://shop.example:8443', $now + 600), $shop, $now), 'another port');
        self::assertNull(ReturnUrl::accept('https://shop.example/account?_sw_payment_token=' . $token($now + 600), $shop, $now), 'another path');
        self::assertNull(ReturnUrl::accept('https://shop.example/payment/finalize-transaction', $shop, $now), 'no token');
        self::assertNull(ReturnUrl::accept(['x'], $shop, $now));
        self::assertNull(ReturnUrl::accept($url('https://shop.example', $now + 600), '', $now), 'no storefront');
    }

    public function testTheDoctorSaysWhenANewInstallsFirstScheduledRunIsDue(): void
    {
        // A new install: the task is queued and has not run. That is not a failure,
        // and "last run never" beside "OpenReceive is ready." read as one.
        $new = \OpenReceive\Shopware\Command\DoctorCommand::scheduledTaskStatus('queued', null);
        self::assertStringContainsString('not run yet', $new);
        self::assertStringContainsString('within five minutes', $new);
        self::assertStringContainsString('scheduled-task:run', $new);
        self::assertStringNotContainsString('never', $new);
        self::assertSame(
            'status scheduled, last run 2026-12-17 09:30:00.000 UTC',
            \OpenReceive\Shopware\Command\DoctorCommand::scheduledTaskStatus('scheduled', '2026-12-17 09:30:00.000'),
        );
    }
}
