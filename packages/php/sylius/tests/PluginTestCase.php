<?php

declare(strict_types=1);

namespace OpenReceive\SyliusPlugin\Tests;

use Doctrine\ORM\EntityManagerInterface;
use Doctrine\ORM\Tools\SchemaTool;
use OpenReceive\Storage\PaymentsSchema;
use OpenReceive\Storage\SqlPaymentRepository;
use OpenReceive\Symfony\EngineFactory;
use OpenReceive\Symfony\Storage\DbalConnection;
use OpenReceive\SyliusPlugin\OpenReceiveSyliusPlugin;
use OpenReceive\SyliusPlugin\Tests\Fixtures\CompletionGuard;
use OpenReceive\SyliusPlugin\Tests\Fixtures\RecordingWalletCheck;
use OpenReceive\Testing\FakeWallet;
use ParagonIE\Halite\KeyFactory;
use Sylius\Bundle\PayumBundle\Model\GatewayConfigInterface as PayumGatewayConfigInterface;
use Sylius\Component\Core\Model\AdjustmentInterface;
use Sylius\Component\Core\Model\ChannelInterface;
use Sylius\Component\Core\Model\CustomerInterface;
use Sylius\Component\Core\Model\OrderInterface;
use Sylius\Component\Core\Model\PaymentInterface;
use Sylius\Component\Core\Model\PaymentMethodInterface;
use Sylius\Component\Core\Model\ShopUserInterface;
use Sylius\Component\Core\OrderCheckoutStates;
use Sylius\Component\Core\OrderPaymentStates;
use Sylius\Component\Order\Model\OrderInterface as BaseOrderInterface;
use Symfony\Bundle\FrameworkBundle\KernelBrowser;
use Symfony\Bundle\FrameworkBundle\Test\WebTestCase;
use Symfony\Component\Filesystem\Filesystem;

/**
 * Every test runs the real Sylius test application (sylius/test-application)
 * with the OpenReceive bundle and this plugin, on SQLite: Sylius's own
 * entities, state machine, payment requests and shop routes, and the
 * engine's real routes, over a FakeWallet and the static $50,000 price.
 *
 * The schema is made once per process. Each test makes its own orders.
 */
abstract class PluginTestCase extends WebTestCase
{
    protected const CHANNEL = 'OR_WEB';
    protected const METHOD = 'OR_LIGHTNING';
    protected const OFFLINE_METHOD = 'OR_BANK_TRANSFER';

    private static bool $schema = false;

    protected KernelBrowser $client;

    protected function setUp(): void
    {
        parent::setUp();
        RecordingWalletCheck::$checked = [];
        CompletionGuard::$block = false;
        self::ensureKernelShutdown();
        $this->client = static::createClient();
        $this->client->disableReboot();
        if (!self::$schema) {
            $this->createSchema();
            self::$schema = true;
        }
        // Each test's FakeWallet numbers its invoices from 1, and the
        // reconcile gate is per database: the engine's tables start empty.
        $connection = new DbalConnection($this->manager()->getConnection());
        foreach (PaymentsSchema::dropStatements() as $statement) {
            $connection->execute($statement);
        }
        PaymentsSchema::migrate($connection);
    }

    /** The encryption key Sylius encrypts gateway configurations with, then Sylius's tables and the engine's. */
    protected function createSchema(): void
    {
        $key = (string) ($_SERVER['SYLIUS_PAYMENT_ENCRYPTION_KEY_PATH'] ?? '');
        if ($key !== '' && !is_file($key)) {
            (new Filesystem())->mkdir(\dirname($key));
            KeyFactory::save(KeyFactory::generateEncryptionKey(), $key);
        }
        $manager = $this->manager();
        $tool = new SchemaTool($manager);
        $metadata = $manager->getMetadataFactory()->getAllMetadata();
        $tool->dropSchema($metadata);
        $tool->createSchema($metadata);
    }

    protected function manager(): EntityManagerInterface
    {
        $manager = static::getContainer()->get('doctrine.orm.entity_manager');
        \assert($manager instanceof EntityManagerInterface);
        return $manager;
    }

    protected function wallet(): FakeWallet
    {
        $wallet = static::getContainer()->get('openreceive.wallet_client');
        \assert($wallet instanceof FakeWallet);
        return $wallet;
    }

    protected function engine(): EngineFactory
    {
        $engine = static::getContainer()->get(EngineFactory::class);
        \assert($engine instanceof EngineFactory);
        return $engine;
    }

    /** @return T */
    protected function service(string $id): object
    {
        return static::getContainer()->get($id);
    }

    protected function channel(): ChannelInterface
    {
        $channels = static::getContainer()->get('sylius.repository.channel');
        $channel = $channels->findOneByCode(self::CHANNEL);
        if ($channel instanceof ChannelInterface) {
            return $channel;
        }
        $manager = $this->manager();
        $currency = static::getContainer()->get('sylius.factory.currency')->createNew();
        $currency->setCode('USD');
        $locale = static::getContainer()->get('sylius.factory.locale')->createNew();
        $locale->setCode('en_US');
        $channel = static::getContainer()->get('sylius.factory.channel')->createNamed('OpenReceive web store');
        \assert($channel instanceof ChannelInterface);
        $channel->setCode(self::CHANNEL);
        $channel->setBaseCurrency($currency);
        $channel->addCurrency($currency);
        $channel->setDefaultLocale($locale);
        $channel->addLocale($locale);
        $channel->setTaxCalculationStrategy('order_items_based');
        $channel->setEnabled(true);
        $manager->persist($currency);
        $manager->persist($locale);
        $manager->persist($channel);
        $manager->flush();
        return $channel;
    }

    /** @param array<string, string> $config */
    protected function paymentMethod(string $code = self::METHOD, string $factory = OpenReceiveSyliusPlugin::GATEWAY, array $config = []): PaymentMethodInterface
    {
        $methods = static::getContainer()->get('sylius.repository.payment_method');
        $method = $methods->findOneBy(['code' => $code]);
        if ($method instanceof PaymentMethodInterface) {
            return $method;
        }
        $method = static::getContainer()->get('sylius.factory.payment_method')->createWithGateway($factory);
        \assert($method instanceof PaymentMethodInterface);
        $method->setCode($code);
        $method->setCurrentLocale('en_US');
        $method->setFallbackLocale('en_US');
        $method->setName($factory === OpenReceiveSyliusPlugin::GATEWAY ? 'Bitcoin Lightning' : 'Bank transfer');
        $method->setEnabled(true);
        $method->addChannel($this->channel());
        $gateway = $method->getGatewayConfig();
        \assert($gateway !== null);
        $gateway->setGatewayName(strtolower($code));
        $gateway->setConfig($config);
        if ($gateway instanceof PayumGatewayConfigInterface) {
            // What the admin form does for a gateway Payum does not know.
            $gateway->setUsePayum(false);
        }
        $this->manager()->persist($method);
        $this->manager()->flush();
        return $method;
    }

    protected function customer(string $email): CustomerInterface
    {
        $customers = static::getContainer()->get('sylius.repository.customer');
        $customer = $customers->findOneBy(['email' => $email]);
        if ($customer instanceof CustomerInterface) {
            return $customer;
        }
        $customer = static::getContainer()->get('sylius.factory.customer')->createNew();
        \assert($customer instanceof CustomerInterface);
        $customer->setEmail($email);
        $customer->setFirstName('Checkout');
        $customer->setLastName('Test');
        $this->manager()->persist($customer);
        $this->manager()->flush();
        return $customer;
    }

    protected function shopUser(string $email): ShopUserInterface
    {
        $customer = $this->customer($email);
        $user = $customer->getUser();
        if ($user instanceof ShopUserInterface) {
            return $user;
        }
        $user = static::getContainer()->get('sylius.factory.shop_user')->createNew();
        \assert($user instanceof ShopUserInterface);
        $user->setCustomer($customer);
        $user->setUsername($email);
        $user->setPlainPassword('openreceive');
        $user->setEnabled(true);
        $this->manager()->persist($user);
        $this->manager()->flush();
        return $user;
    }

    /** A placed order of $12.50 (in hundredths of $currency), waiting for its payment by $method. */
    protected function placeOrder(?PaymentMethodInterface $method = null, int $amount = 1250, string $email = 'info@openreceive.org', string $currency = 'USD'): OrderInterface
    {
        $method ??= $this->paymentMethod();
        $order = static::getContainer()->get('sylius.factory.order')->createNew();
        \assert($order instanceof OrderInterface);
        $order->setChannel($this->channel());
        $order->setCurrencyCode($currency);
        $order->setLocaleCode('en_US');
        $order->setCustomer($this->customer($email));
        $order->setNumber(sprintf('%09d', random_int(1, 999_999_999)));
        $order->setTokenValue(bin2hex(random_bytes(10)));
        $order->setCheckoutState(OrderCheckoutStates::STATE_COMPLETED);
        $order->setState(BaseOrderInterface::STATE_NEW);
        $order->setPaymentState(OrderPaymentStates::STATE_AWAITING_PAYMENT);
        $order->setCheckoutCompletedAt(new \DateTime());
        // The order's total: one shipping charge stands in for its items.
        $adjustment = static::getContainer()->get('sylius.factory.adjustment')->createNew();
        $adjustment->setType(AdjustmentInterface::SHIPPING_ADJUSTMENT);
        $adjustment->setLabel('Shipping');
        $adjustment->setAmount($amount);
        $order->addAdjustment($adjustment);

        $payment = static::getContainer()->get('sylius.factory.payment')->createWithAmountAndCurrencyCode($amount, $currency);
        \assert($payment instanceof PaymentInterface);
        $payment->setMethod($method);
        $payment->setState(PaymentInterface::STATE_NEW);
        $order->addPayment($payment);

        $this->manager()->persist($order);
        $this->manager()->flush();
        return $order;
    }

    /** The order as the database has it now. */
    protected function reload(OrderInterface $order): OrderInterface
    {
        $id = $order->getId();
        $this->manager()->clear();
        $fresh = $this->manager()->find($order::class, $id);
        \assert($fresh instanceof OrderInterface);
        return $fresh;
    }

    /**
     * @param array<string, mixed> $body
     * @return array{0: int, 1: array<string, mixed>}
     */
    protected function json(string $method, string $path, array $body = [], ?KernelBrowser $client = null): array
    {
        $client ??= $this->client;
        $client->request($method, $path, [], [], ['CONTENT_TYPE' => 'application/json', 'HTTP_ACCEPT' => 'application/json'], $body === [] ? null : json_encode($body, JSON_THROW_ON_ERROR));
        $response = $client->getResponse();
        $decoded = json_decode((string) $response->getContent(), true);
        return [$response->getStatusCode(), is_array($decoded) ? $decoded : []];
    }

    /** Opens the order's pay page the way Sylius sends a customer there, and returns its HTML. */
    protected function openPayPage(OrderInterface $order): string
    {
        $this->client->request('GET', '/en_US/order/' . $order->getTokenValue() . '/pay');
        $response = $this->client->getResponse();
        self::assertTrue($response->isRedirect(), 'Sylius sends the customer to the payment request: ' . $response->getStatusCode());
        self::assertMatchesRegularExpression('#/pay/[0-9a-f-]{36}$#', (string) $response->headers->get('Location'));
        $this->client->followRedirect();
        self::assertSame(200, $this->client->getResponse()->getStatusCode(), substr((string) $this->client->getResponse()->getContent(), 0, 2000));
        return (string) $this->client->getResponse()->getContent();
    }

    /**
     * A swap of the order as the engine stores one, started $age seconds ago
     * and still waiting for its deposit. Returns its payment hash.
     */
    protected function swapAttempt(OrderInterface $order, string $asset, int $age = 60): string
    {
        $reference = (string) $order->getId();
        $hash = hash('sha256', $reference . ':' . $asset);
        $made = time() - $age;
        (new SqlPaymentRepository($this->engine()->connection()))->commitAttempt($reference, $hash, [
            'reference' => $reference, 'payment_hash' => $hash, 'bolt11' => 'lnbc' . substr($hash, 0, 8),
            'amount_msats' => 25_000_000, 'created_at' => $made, 'expires_at' => $made + 3600, 'fiat_quote' => null,
        ], ['version' => 1, 'provider_order' => [
            'provider' => 'fixedfloat', 'provider_order_id' => 'o-' . $asset, 'provider_token' => 't', 'pay_in_asset' => $asset,
            'deposit_address' => 'addr', 'deposit_amount' => '1.05', 'expires_at' => $made + 3600, 'state' => 'awaiting_deposit',
        ]]);
        return $hash;
    }

    /**
     * The refund screen of one swap, as the pay page and the thank-you page print it. It says in
     * so many words that the page's address does not bring the customer back (the thank-you page
     * shows once per visit): a checkout left to decide for itself may take the page for the way back.
     */
    protected static function refundScreen(OrderInterface $order, string $hash): string
    {
        return '<openreceive-checkout refund-only reference="' . $order->getId() . '" prefix="/openreceive" resume-payment-hash="' . $hash . '" resumable="false"></openreceive-checkout>';
    }

    /** Mints the order's invoice through the checkout's own route, as the element does. */
    protected function createCheckout(OrderInterface $order, ?KernelBrowser $client = null): string
    {
        [$status, $body] = $this->json('POST', '/openreceive/checkouts', ['reference' => (string) $order->getId()], $client);
        self::assertSame(201, $status, json_encode($body) ?: '');
        $hash = $body['checkout']['payment_hash'] ?? null;
        self::assertIsString($hash);
        return $hash;
    }
}
