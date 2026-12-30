<?php

declare(strict_types=1);

namespace Paymenter\Extensions\Gateways\OpenReceive\Tests;

use Illuminate\Contracts\Validation\ValidationRule;
use OpenReceive\Nwc\ReceiveNwcClient;
use OpenReceive\Nwc\WalletUnavailableError;
use OpenReceive\Server\Service;
use Paymenter\Extensions\Gateways\OpenReceive\OpenReceive;
use Paymenter\Extensions\Gateways\OpenReceive\Support\SwapCodeRule;
use Paymenter\Extensions\Gateways\OpenReceive\Support\WalletCodeRule;
use PHPUnit\Framework\TestCase;

require_once __DIR__ . '/Fixtures/PaymenterModels.php';
require_once __DIR__ . '/Fixtures/PaymenterGateway.php';
require_once dirname(__DIR__) . '/OpenReceive.php';

/**
 * The admin area saves a wallet code the way openreceive:configure does: only
 * after the wallet answered as receive-only. Paymenter runs a field's rules
 * before it saves the gateway, and saves nothing when one fails.
 */
final class WalletCodeRuleTest extends TestCase
{
    private const CODE = 'nostr+walletconnect://' . 'ab' . '?relay=wss://relay.example&secret=' . 'cd';

    /** @var list<string> the codes the wallet was asked about */
    private array $asked = [];

    /** @return list<string> what Paymenter shows under the field; empty when the field passes */
    private function failures(WalletCodeRule $rule, mixed $typed): array
    {
        $failures = [];
        $rule->validate('data.settings.nwc_uri', $typed, static function (string $message) use (&$failures): void {
            $failures[] = $message;
        });
        return $failures;
    }

    /**
     * The engine's own check on a wallet that advertises these methods.
     *
     * @param list<string> $methods
     */
    private function walletAdvertising(array $methods, string $saved = ''): WalletCodeRule
    {
        $wallet = $this->createStub(ReceiveNwcClient::class);
        $wallet->method('preflight')->willReturn(['methods' => $methods, 'encryption' => ['nip44_v2']]);
        return new WalletCodeRule(
            static fn (): string => $saved,
            function (string $code) use ($wallet): void {
                $this->asked[] = $code;
                new Service($wallet, false);
            },
        );
    }

    public function testTheSettingsFormChecksTheWalletCodeField(): void
    {
        $fields = array_column((new OpenReceive())->getConfig(), null, 'name');

        self::assertCount(1, $fields['nwc_uri']['validation']);
        self::assertInstanceOf(WalletCodeRule::class, $fields['nwc_uri']['validation'][0]);
        // Paymenter hands a rule that is an object to Laravel's validator as it is; a closure it would call first.
        self::assertInstanceOf(ValidationRule::class, $fields['nwc_uri']['validation'][0]);
        self::assertNotInstanceOf(\Closure::class, $fields['nwc_uri']['validation'][0]);
        self::assertCount(1, $fields['lsc_uri_primary']['validation']);
        self::assertInstanceOf(SwapCodeRule::class, $fields['lsc_uri_primary']['validation'][0]);
        self::assertInstanceOf(ValidationRule::class, $fields['lsc_uri_primary']['validation'][0]);
    }

    public function testASwapCodeThatDoesNotReadAsOneIsNotSaved(): void
    {
        $failures = static function (mixed $typed): array {
            $failures = [];
            (new SwapCodeRule())->validate('data.settings.lsc_uri_primary', $typed, static function (string $message) use (&$failures): void {
                $failures[] = $message;
            });
            return $failures;
        };

        self::assertSame([], $failures(' lightning+swapconnect://swap.example?key=k&secret=s '), 'a code that reads as one');
        self::assertSame([], $failures(''), 'the field is optional');
        self::assertSame([], $failures(null));
        foreach (['https://swap.example/?key=k&secret=s-private', 'lightning+swapconnect://swap.example?key=k-private', 'pasted-the-wrong-thing'] as $typed) {
            $said = $failures($typed);
            self::assertCount(1, $said, $typed);
            self::assertStringStartsWith('Nothing was saved: LSC URI', $said[0]);
            self::assertStringNotContainsString($typed, $said[0]);
            self::assertStringNotContainsString('private', $said[0]);
        }
    }

    public function testANewCodeOfAReceiveOnlyWalletPasses(): void
    {
        $rule = $this->walletAdvertising(['make_invoice', 'lookup_invoice', 'list_transactions']);

        self::assertSame([], $this->failures($rule, '  ' . self::CODE . "\n"));
        self::assertSame([self::CODE], $this->asked, 'the wallet was asked about the code as it will be saved');
    }

    public function testANewCodeThatCanSpendIsNotSaved(): void
    {
        $rule = $this->walletAdvertising(['make_invoice', 'lookup_invoice', 'list_transactions', 'pay_invoice'], saved: 'nostr+walletconnect://the-code-saved-before');

        $failures = $this->failures($rule, self::CODE);

        self::assertCount(1, $failures);
        self::assertStringStartsWith('Nothing was saved: This NWC connection is NOT receive-only.', $failures[0]);
        self::assertStringContainsString('pay_invoice', $failures[0]);
        self::assertSame([self::CODE], $this->asked);
    }

    public function testAWalletThatCouldNotBeAskedIsNotAReasonToSaveTheCodeUnchecked(): void
    {
        $typed = 'not-a-wallet-code-but-still-private';
        $rule = new WalletCodeRule(
            static fn (): string => '',
            static fn (string $code): never => throw new WalletUnavailableError("The relay did not answer for {$code} and " . self::CODE . ' in time.'),
        );

        $failures = $this->failures($rule, $typed);

        self::assertSame(['Nothing was saved: The relay did not answer for [REDACTED] and [REDACTED_NWC] in time.'], $failures, 'the reason, without what was typed');
    }

    public function testTheCodeThatIsAlreadySavedIsNotAskedAboutAgain(): void
    {
        // Every save of the gateway posts the saved code back: its name must save while the relay is down.
        $rule = new WalletCodeRule(
            static fn (): string => self::CODE,
            static fn (string $code): never => self::fail('the wallet was asked about the saved code'),
        );

        self::assertSame([], $this->failures($rule, self::CODE));
        self::assertSame([], $this->failures($rule, ' ' . self::CODE . ' '));
    }

    public function testAnEmptyFieldIsLeftToPaymentersOwnRequiredRule(): void
    {
        $rule = new WalletCodeRule(
            static fn (): string => self::fail('nothing to compare'),
            static fn (string $code): never => self::fail('nothing to ask'),
        );

        self::assertSame([], $this->failures($rule, ''));
        self::assertSame([], $this->failures($rule, '   '));
        self::assertSame([], $this->failures($rule, null));
    }

    public function testASavedCodeThatCannotBeReadDoesNotLetANewOneThroughUnchecked(): void
    {
        $rule = new WalletCodeRule(
            static fn (): string => throw new \RuntimeException('The payload is invalid.'),
            static fn (string $code): never => self::fail('not reached'),
        );

        self::assertSame(['Nothing was saved: The payload is invalid.'], $this->failures($rule, self::CODE));
    }
}
