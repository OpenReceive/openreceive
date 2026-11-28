<?php

declare(strict_types=1);

/*
 * The end-to-end shop's one manual step, done the way the admin form does
 * it: a "Bitcoin Lightning (OpenReceive)" payment method on every channel,
 * its wallet code (read from the file OPENRECEIVE_E2E_NWC_FILE names, never
 * printed) checked receive-only against the wallet, then saved in Sylius's
 * encrypted gateway configuration. Prints what the browser run needs.
 */

use OpenReceive\SyliusPlugin\Gateway\WalletCheck;
use OpenReceive\SyliusPlugin\OpenReceiveSyliusPlugin;
use Sylius\Bundle\PayumBundle\Model\GatewayConfigInterface as PayumGatewayConfigInterface;
use Sylius\Component\Core\Model\ChannelInterface;
use Sylius\Component\Core\Model\PaymentMethodInterface;
use Sylius\Component\Core\Model\ProductVariantInterface;

$plugin = dirname(__DIR__, 2);
require $plugin . '/vendor/autoload.php';
require $plugin . '/vendor/sylius/test-application/config/bootstrap.php';

$code = trim((string) file_get_contents((string) getenv('OPENRECEIVE_E2E_NWC_FILE')));
$problem = (new WalletCheck())->problem($code);
if ($problem !== null) {
    fwrite(STDERR, "The wallet code did not pass the receive-only check: {$problem}\n");
    exit(1);
}

$kernel = new Sylius\TestApplication\Kernel((string) $_SERVER['APP_ENV'], (bool) $_SERVER['APP_DEBUG']);
$kernel->boot();
$container = $kernel->getContainer();
$manager = $container->get('doctrine')->getManager();

$channels = $container->get('sylius.repository.channel')->findAll();
$method = $container->get('sylius.repository.payment_method')->findOneBy(['code' => 'OPENRECEIVE']);
if (!$method instanceof PaymentMethodInterface) {
    $method = $container->get('sylius.factory.payment_method')->createWithGateway(OpenReceiveSyliusPlugin::GATEWAY);
    $method->setCode('OPENRECEIVE');
    foreach (['en_US', 'de_DE', 'fr_FR', 'pl_PL', 'es_ES', 'es_MX', 'pt_PT', 'zh_CN'] as $locale) {
        $method->setCurrentLocale($locale);
        $method->setFallbackLocale($locale);
        $method->setName('Bitcoin Lightning');
    }
    $method->setPosition(0);
    $method->getGatewayConfig()->setGatewayName('openreceive');
    if ($method->getGatewayConfig() instanceof PayumGatewayConfigInterface) {
        $method->getGatewayConfig()->setUsePayum(false);
    }
    $manager->persist($method);
}
$method->setEnabled(true);
$method->getGatewayConfig()->setConfig(['nwc_uri' => $code, 'lsc_uri_primary' => '', 'lsc_uri_backup' => '']);
foreach ($channels as $channel) {
    $method->addChannel($channel);
}
$manager->flush();

$channel = $channels[0];
assert($channel instanceof ChannelInterface);
$variant = null;
foreach ($container->get('sylius.repository.product_variant')->findAll() as $candidate) {
    assert($candidate instanceof ProductVariantInterface);
    $pricing = $candidate->getChannelPricingForChannel($channel);
    if ($candidate->isEnabled() && $candidate->getProduct()?->isEnabled() && $pricing !== null && $pricing->getPrice() > 0 && $candidate->isInStock()) {
        // A simple product (one variant) needs no option picked on its page.
        $variant ??= $candidate;
        if ($candidate->getProduct()?->isSimple()) {
            $variant = $candidate;
            break;
        }
    }
}
$shipping = null;
foreach ($container->get('sylius.repository.shipping_method')->findAll() as $candidate) {
    if ($candidate->isEnabled() && $candidate->getChannels()->contains($channel)) {
        $shipping = $candidate;
        break;
    }
}

echo json_encode([
    'channel' => $channel->getCode(),
    'currency' => $channel->getBaseCurrency()?->getCode(),
    'variant' => $variant?->getCode(),
    'product' => $variant?->getProduct()?->getTranslation('en_US')->getSlug(),
    'simple' => $variant !== null && $variant->getProduct()?->isSimple(),
    'shipping' => $shipping?->getCode(),
    'payment' => $method->getCode(),
], JSON_THROW_ON_ERROR), "\n";
