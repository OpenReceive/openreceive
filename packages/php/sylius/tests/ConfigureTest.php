<?php

declare(strict_types=1);

namespace OpenReceive\SyliusPlugin\Tests;

use OpenReceive\SyliusPlugin\Command\ConfigureCommand;
use OpenReceive\SyliusPlugin\Gateway\GatewaySettings;
use OpenReceive\SyliusPlugin\Gateway\WalletCheck;
use OpenReceive\SyliusPlugin\Tests\Fixtures\RecordingWalletCheck;
use OpenReceive\SyliusPlugin\Tests\Fixtures\ScriptedWallet;
use Sylius\Bundle\PayumBundle\Model\GatewayConfigInterface as PayumGatewayConfigInterface;
use Sylius\Component\Core\Model\PaymentMethodInterface;
use Symfony\Bundle\FrameworkBundle\Console\Application;
use Symfony\Component\Console\Input\ArrayInput;
use Symfony\Component\Console\Output\BufferedOutput;
use Symfony\Component\Console\Tester\CommandTester;

/**
 * `openreceive:configure`: codes from stdin only, a new wallet code checked
 * with the wallet before anything is saved, the payment method made or
 * updated, and no value ever printed. Each test starts with no payment
 * method at all.
 */
final class ConfigureTest extends PluginTestCase
{
    private static bool $fresh = false;

    protected function setUp(): void
    {
        parent::setUp();
        // Other suites leave OpenReceive methods with orders behind: start
        // this class on an empty schema once, then remove what each test made.
        if (!self::$fresh) {
            $this->createSchema();
            self::$fresh = true;
        }
        $this->channel();
        foreach ($this->methods() as $method) {
            $this->manager()->remove($method);
        }
        $this->manager()->flush();
        $this->manager()->clear();
    }

    /** A well-formed code that names no wallet; the wallet behind it is a fake. */
    private static function code(string $digit): string
    {
        return 'nostr+walletconnect://' . str_repeat('e', 64) . '?relay=wss://relay.example&secret=' . str_repeat($digit, 64);
    }

    /** @param array<string, mixed> $options */
    private function configure(array $options, string $stdin = '', ?WalletCheck $check = null): CommandTester
    {
        if ($check === null) {
            $command = (new Application($this->client->getKernel()))->find('openreceive:configure');
        } else {
            $container = static::getContainer();
            $command = new ConfigureCommand(
                $container->get(GatewaySettings::class),
                $check,
                $container->get('sylius.factory.payment_method'),
                $container->get('sylius.repository.channel'),
                $container->get('sylius.repository.locale'),
                $container->get('doctrine'),
                (string) $container->getParameter('sylius.model.payment_method.class'),
            );
        }
        $tester = new CommandTester($command);
        $tester->setInputs([$stdin]);
        $tester->execute($options);
        return $tester;
    }

    /** @return list<PaymentMethodInterface> */
    private function methods(): array
    {
        $this->manager()->clear();
        $settings = $this->service(GatewaySettings::class);
        \assert($settings instanceof GatewaySettings);
        return $settings->methods();
    }

    public function testTheFirstWalletCodeMakesTheMethodOnEveryChannel(): void
    {
        $code = self::code('1');
        $tester = $this->configure(['--nwc-uri' => '-'], $code);
        self::assertSame(0, $tester->getStatusCode(), $tester->getDisplay());
        self::assertSame([$code], RecordingWalletCheck::$checked, 'the wallet was asked first');

        $methods = $this->methods();
        self::assertCount(1, $methods);
        $method = $methods[0];
        self::assertSame('openreceive', $method->getCode());
        self::assertSame('Bitcoin Lightning', $method->getName());
        self::assertTrue($method->isEnabled());
        self::assertTrue($method->hasChannel($this->channel()));
        self::assertSame($code, GatewaySettings::codesOf($method)['nwc_uri']);
        $gateway = $method->getGatewayConfig();
        self::assertInstanceOf(PayumGatewayConfigInterface::class, $gateway);
        self::assertFalse($gateway->getUsePayum());

        $raw = (string) $this->manager()->getConnection()->fetchOne('SELECT config FROM sylius_gateway_config WHERE id = ?', [$gateway->getId()]);
        self::assertStringNotContainsString(str_repeat('1', 64), $raw, 'Sylius encrypts it');
        self::assertStringNotContainsString(str_repeat('1', 64), $tester->getDisplay());
        self::assertStringContainsString('NWC code:                set', $tester->getDisplay());
        self::assertStringContainsString('swap provider code:      unset', $tester->getDisplay());
        self::assertSame($code, $this->engine()->environment()['NWC_URI'], 'the engine reads it');
    }

    public function testLaterRunsUpdateTheFirstMethodByPosition(): void
    {
        $this->configure(['--nwc-uri' => '-'], self::code('1'));
        $swap = 'lightning+swapconnect://swaps.example/v1?key=key-one&secret=' . str_repeat('f', 40);
        $tester = $this->configure(['--lsc-uri-primary' => '-', '--name' => 'Pay with Bitcoin'], $swap);
        self::assertSame(0, $tester->getStatusCode(), $tester->getDisplay());
        self::assertStringNotContainsString(str_repeat('f', 40), $tester->getDisplay());
        self::assertStringContainsString('swap provider code:      set', $tester->getDisplay());

        $methods = $this->methods();
        self::assertCount(1, $methods, 'no second method');
        self::assertSame('Pay with Bitcoin', $methods[0]->getName());
        self::assertSame(['nwc_uri' => self::code('1'), 'lsc_uri_primary' => $swap, 'lsc_uri_backup' => ''], GatewaySettings::codesOf($methods[0]));

        $tester = $this->configure(['--remove-lsc' => true]);
        self::assertSame(0, $tester->getStatusCode(), $tester->getDisplay());
        self::assertSame('', GatewaySettings::codesOf($this->methods()[0])['lsc_uri_primary']);
        self::assertSame(self::code('1'), GatewaySettings::codesOf($this->methods()[0])['nwc_uri'], 'the wallet code stays');
    }

    public function testASwapCodeThatIsNotOneIsRefusedAndNothingIsSaved(): void
    {
        $this->configure(['--nwc-uri' => '-'], self::code('1'));
        foreach (['--lsc-uri-primary', '--lsc-uri-backup'] as $flag) {
            $tester = $this->configure([$flag => '-'], 'lsc://swaps.example/v1?key=key-one&secret=secret-one');
            self::assertSame(1, $tester->getStatusCode(), $tester->getDisplay());
            self::assertStringContainsString('Nothing was saved', $tester->getDisplay());
            self::assertStringContainsString('not a swap provider code', $tester->getDisplay());
            self::assertStringNotContainsString('secret-one', $tester->getDisplay());
        }
        self::assertSame(['nwc_uri' => self::code('1'), 'lsc_uri_primary' => '', 'lsc_uri_backup' => ''], GatewaySettings::codesOf($this->methods()[0]));
    }

    public function testASpendCapableCodeIsRefusedAndNothingIsSaved(): void
    {
        $check = new WalletCheck(new ScriptedWallet(['make_invoice', 'list_transactions', 'pay_invoice']));
        $tester = $this->configure(['--nwc-uri' => '-'], self::code('2'), $check);
        self::assertSame(1, $tester->getStatusCode());
        self::assertStringContainsString('Nothing was saved', $tester->getDisplay());
        self::assertStringContainsString('NOT receive-only', $tester->getDisplay());
        self::assertStringNotContainsString(str_repeat('2', 64), $tester->getDisplay());
        self::assertSame([], $this->methods(), 'no method was made');

        // Over a saved code, too: the saved one stays.
        $this->configure(['--nwc-uri' => '-'], self::code('1'));
        $this->configure(['--nwc-uri' => '-'], self::code('2'), $check);
        self::assertSame(self::code('1'), GatewaySettings::codesOf($this->methods()[0])['nwc_uri']);
    }

    public function testAWalletThatCannotMakeInvoicesIsRefused(): void
    {
        $check = new WalletCheck(new ScriptedWallet(['list_transactions']));
        $tester = $this->configure(['--nwc-uri' => '-'], self::code('3'), $check);
        self::assertSame(1, $tester->getStatusCode());
        self::assertStringContainsString('make_invoice', $tester->getDisplay());
        self::assertSame([], $this->methods());
    }

    public function testACodeIsNeverAnArgument(): void
    {
        $tester = $this->configure(['--nwc-uri' => self::code('4')]);
        self::assertSame(1, $tester->getStatusCode());
        self::assertStringContainsString('accepts only - (stdin)', $tester->getDisplay());
        self::assertStringNotContainsString(str_repeat('4', 64), $tester->getDisplay());
        self::assertSame([], RecordingWalletCheck::$checked);

        self::assertSame(1, $this->configure(['--nwc-uri' => '-', '--lsc-uri-primary' => '-'], 'x')->getStatusCode(), 'one code per run');
        self::assertSame(1, $this->configure(['--nwc-uri' => '-'], '')->getStatusCode(), 'empty stdin');
        self::assertSame(1, $this->configure(['--lsc-uri-primary' => '-'], 'lightning+swapconnect://swaps.example?key=k&secret=s')->getStatusCode(), 'a swap code needs the method first');
        self::assertSame([], $this->methods());
    }

    public function testDoctorNamesTheMethodThatHoldsTheCodes(): void
    {
        // Through the application, which dispatches the console events the extra line
        // hangs on; --verbose outweighs the suite's SHELL_VERBOSITY=-1.
        $doctor = function (): string {
            $application = new Application($this->client->getKernel());
            $application->setAutoExit(false);
            $output = new BufferedOutput();
            $application->setCatchExceptions(false);
            $code = $application->run(new ArrayInput(['command' => 'openreceive:doctor', '--no-wallet' => true, '--verbose' => 1]), $output);
            self::assertSame(0, $code);
            return $output->fetch();
        };
        self::assertStringContainsString('Sylius payment method: none yet', $doctor());

        $this->configure(['--nwc-uri' => '-'], self::code('5'));
        $out = $doctor();
        self::assertStringContainsString('Sylius payment method: openreceive ("Bitcoin Lightning") holds the codes', $out);
        self::assertStringContainsString('NWC_URI:          set', $out);
        self::assertStringNotContainsString(str_repeat('5', 64), $out);
    }
}
