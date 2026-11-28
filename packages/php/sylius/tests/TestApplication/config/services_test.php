<?php

declare(strict_types=1);

use OpenReceive\Rates\StaticPriceProvider;
use OpenReceive\SyliusPlugin\Tests\Fixtures\CompletionGuard;
use OpenReceive\SyliusPlugin\Tests\Fixtures\RecordingWalletCheck;
use OpenReceive\SyliusPlugin\Gateway\WalletCheck;
use OpenReceive\Testing\FakeWallet;
use Symfony\Component\DependencyInjection\Loader\Configurator\ContainerConfigurator;

/*
 * In the test environment the engine runs on its fakes, through the Symfony
 * bundle's seams: a FakeWallet for the wallet (settled by the tests) and the
 * static $50,000 price, so no test reaches a relay or a price feed.
 */
return function (ContainerConfigurator $container): void {
    if (!str_starts_with($container->env(), 'test')) {
        return;
    }
    $services = $container->services();
    $services->set('openreceive.wallet_client', FakeWallet::class)->public();
    $services->set('openreceive.price_provider', StaticPriceProvider::class);
    $services->set(WalletCheck::class, RecordingWalletCheck::class)->public();
    $services->set(CompletionGuard::class)
        ->tag('kernel.event_listener', ['event' => 'workflow.sylius_payment.guard.complete']);
};
