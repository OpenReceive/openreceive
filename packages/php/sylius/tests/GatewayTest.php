<?php

declare(strict_types=1);

namespace OpenReceive\SyliusPlugin\Tests;

use OpenReceive\SyliusPlugin\Gateway\GatewayConfigurationType;
use OpenReceive\SyliusPlugin\Gateway\GatewaySettings;
use OpenReceive\SyliusPlugin\Tests\Fixtures\RecordingWalletCheck;
use Symfony\Bundle\FrameworkBundle\Console\Application;
use Symfony\Component\Console\Tester\CommandTester;
use Symfony\Component\Form\FormFactoryInterface;
use Symfony\Component\Form\FormInterface;

/**
 * The payment method's settings: the codes live in Sylius's encrypted
 * gateway configuration, the form never shows them again, a new wallet code
 * is checked before it is saved, and the engine reads them from there.
 */
final class GatewayTest extends PluginTestCase
{
    /** A well-formed code that names no wallet; the tests never reach a relay. */
    private static function code(string $secret): string
    {
        return 'nostr+walletconnect://' . str_repeat('b', 64) . '?relay=wss://relay.example&secret=' . $secret;
    }

    /** @param array<string, mixed> $saved */
    private function form(array $saved): FormInterface
    {
        $factory = $this->service('form.factory');
        \assert($factory instanceof FormFactoryInterface);
        return $factory->create(GatewayConfigurationType::class, $saved, ['csrf_protection' => false]);
    }

    public function testRegisteredAsASyliusGateway(): void
    {
        $factories = static::getContainer()->getParameter('sylius.gateway_factories');
        self::assertSame('Bitcoin Lightning (OpenReceive)', $factories['openreceive'] ?? null);
    }

    public function testABlankFieldKeepsTheSavedCode(): void
    {
        $saved = ['nwc_uri' => self::code(str_repeat('1', 64)), 'lsc_uri_primary' => 'lsc://saved', 'lsc_uri_backup' => ''];
        $form = $this->form($saved);
        $form->submit(['nwc_uri' => '', 'lsc_uri_primary' => '', 'lsc_uri_backup' => '']);
        self::assertTrue($form->isValid(), (string) $form->getErrors(true));
        self::assertSame($saved, $form->getData());
        self::assertSame([], RecordingWalletCheck::$checked, 'an unchanged code is not checked again');
        self::assertSame('', $form->createView()->children['nwc_uri']->vars['value'], 'the saved code is never sent to the browser');
    }

    public function testANewCodeIsCheckedBeforeItIsSaved(): void
    {
        $new = self::code(str_repeat('2', 64));
        $form = $this->form([]);
        $form->submit(['nwc_uri' => '  ' . $new . ' ']);
        self::assertTrue($form->isValid(), (string) $form->getErrors(true));
        self::assertSame($new, $form->getData()['nwc_uri']);
        self::assertSame([$new], RecordingWalletCheck::$checked);
    }

    public function testASpendCapableCodeIsRefused(): void
    {
        $form = $this->form([]);
        $form->submit(['nwc_uri' => self::code('spend' . str_repeat('3', 59))]);
        self::assertFalse($form->isValid());
        self::assertStringContainsString('NOT receive-only', (string) $form->get('nwc_uri')->getErrors());
    }

    public function testAWalletCodeIsRequired(): void
    {
        $form = $this->form([]);
        $form->submit([]);
        self::assertFalse($form->isValid());
        self::assertStringContainsString('Paste the receive-only NWC code', (string) $form->get('nwc_uri')->getErrors());
    }

    public function testASwapCodeThatIsNotOneIsRefused(): void
    {
        $wallet = self::code(str_repeat('5', 64));
        $swap = 'lightning+swapconnect://swaps.example/v1?key=key-one&secret=secret-one';
        foreach (['lsc_uri_primary', 'lsc_uri_backup'] as $field) {
            $refused = ['lsc://swaps.example/v1?key=key-one&secret=secret-one', 'https://swaps.example/v1?key=key-one&secret=secret-one', 'lightning+swapconnect://swaps.example/v1?key=key-one'];
            foreach ($refused as $code) {
                $form = $this->form(['nwc_uri' => $wallet, 'lsc_uri_primary' => '', 'lsc_uri_backup' => '']);
                $form->submit([$field => $code]);
                self::assertFalse($form->isValid(), $field . ' took ' . $code);
                $errors = (string) $form->get($field)->getErrors();
                self::assertStringContainsString('not a swap provider code', $errors);
                self::assertStringNotContainsString('secret-one', $errors);
            }
            $form = $this->form(['nwc_uri' => $wallet, 'lsc_uri_primary' => '', 'lsc_uri_backup' => '']);
            $form->submit([$field => ' ' . $swap . ' ']);
            self::assertTrue($form->isValid(), (string) $form->getErrors(true));
            self::assertSame($swap, $form->getData()[$field]);
        }
    }

    public function testTheSwapFieldNamesTheCodeASwapProviderGives(): void
    {
        $help = (string) $this->form([])->createView()->children['lsc_uri_primary']->vars['help'];
        self::assertStringContainsString('lightning+swapconnect://', $help);
        self::assertStringNotContainsString('lsc://', $help);
    }

    public function testTheSwapCodesCanBeRemoved(): void
    {
        $form = $this->form(['nwc_uri' => self::code(str_repeat('4', 64)), 'lsc_uri_primary' => 'lsc://a', 'lsc_uri_backup' => 'lsc://b']);
        $form->submit(['forget_swap_codes' => '1']);
        self::assertTrue($form->isValid(), (string) $form->getErrors(true));
        self::assertSame('', $form->getData()['lsc_uri_primary']);
        self::assertSame('', $form->getData()['lsc_uri_backup']);
        self::assertArrayNotHasKey('forget_swap_codes', $form->getData());
    }

    public function testTheEngineReadsTheMethodsCodesEncryptedAtRest(): void
    {
        $code = self::code(str_repeat('5', 64));
        $method = $this->paymentMethod('OR_SETTINGS', 'openreceive', ['nwc_uri' => $code, 'lsc_uri_primary' => '', 'lsc_uri_backup' => '']);
        $method->setPosition(-10);
        $this->manager()->flush();

        $raw = (string) $this->manager()->getConnection()->fetchOne('SELECT config FROM sylius_gateway_config WHERE gateway_name = ?', ['or_settings']);
        self::assertNotSame('', $raw);
        self::assertStringNotContainsString(str_repeat('5', 64), $raw, 'Sylius encrypts the gateway configuration');

        $this->manager()->clear();
        $settings = $this->service(GatewaySettings::class);
        \assert($settings instanceof GatewaySettings);
        $env = $settings->environment(['NWC_URI' => 'from-the-environment', 'LSC_URI_PRIMARY' => 'lsc://env']);
        self::assertSame($code, $env['NWC_URI']);
        self::assertSame('', $env['LSC_URI_PRIMARY'], 'the method\'s codes are one set');
        self::assertSame($code, $this->engine()->environment()['NWC_URI']);

        $tester = new CommandTester((new Application($this->client->getKernel()))->find('openreceive:doctor'));
        $tester->execute(['--no-wallet' => true]);
        self::assertStringContainsString('NWC_URI:          set', $tester->getDisplay());
        self::assertStringNotContainsString(str_repeat('5', 64), $tester->getDisplay());

        $method = $this->paymentMethod('OR_SETTINGS');
        $method->setEnabled(false);
        $this->manager()->flush();
        $this->manager()->clear();
        self::assertNotSame($code, $settings->environment([])['NWC_URI'] ?? null, 'a disabled method pays nothing');
    }

    public function testTheChannelsCurrenciesArePriced(): void
    {
        $this->channel();
        $settings = $this->service(GatewaySettings::class);
        \assert($settings instanceof GatewaySettings);
        self::assertSame(['GBP', 'USD'], $settings->priceCurrencies(['GBP']));
    }
}
