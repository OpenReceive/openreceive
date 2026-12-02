<?php

declare(strict_types=1);

namespace OpenReceive\Symfony\Tests\Fixtures;

use Doctrine\Bundle\DoctrineBundle\DoctrineBundle;
use OpenReceive\Rates\StaticPriceProvider;
use OpenReceive\Symfony\OpenReceiveBundle;
use OpenReceive\Testing\FakeSwapProvider;
use OpenReceive\Testing\FakeWallet;
use Symfony\Bundle\FrameworkBundle\FrameworkBundle;
use Symfony\Bundle\FrameworkBundle\Kernel\MicroKernelTrait;
use Symfony\Component\DependencyInjection\Loader\Configurator\ContainerConfigurator;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\HttpKernel\Kernel;
use Symfony\Component\Routing\Loader\Configurator\RoutingConfigurator;

/**
 * A minimal app: FrameworkBundle, DoctrineBundle on an sqlite file, and the
 * OpenReceive bundle with its three seams set to the engine's fakes (the same
 * seams the Laravel tests bind), so every test runs the real bundle, routes
 * and engine with no wallet and no network.
 */
final class TestKernel extends Kernel
{
    use MicroKernelTrait;

    /** @param array<string, mixed> $openreceive */
    public function __construct(
        string $environment,
        private readonly string $dir,
        private readonly array $openreceive = [],
        private readonly bool $mountRoutes = true,
        private readonly bool $withSeams = false,
    ) {
        parent::__construct($environment, false);
    }

    public function registerBundles(): iterable
    {
        yield new FrameworkBundle();
        yield new DoctrineBundle();
        yield new OpenReceiveBundle();
    }

    public function getProjectDir(): string
    {
        return $this->dir;
    }

    public function getCacheDir(): string
    {
        return $this->dir . '/var/cache/' . $this->environment . '-' . substr(sha1(serialize([$this->openreceive, $this->mountRoutes, $this->withSeams])), 0, 8);
    }

    public function getLogDir(): string
    {
        return $this->dir . '/var/log';
    }

    protected function configureContainer(ContainerConfigurator $container): void
    {
        $container->extension('framework', [
            'test' => true,
            'secret' => 'test',
            'http_method_override' => false,
            'handle_all_throwables' => true,
            'php_errors' => ['log' => true],
        ]);
        $container->extension('doctrine', [
            'dbal' => ['url' => 'sqlite:///' . $this->dir . '/app.db'],
        ]);
        $container->extension('openreceive', $this->openreceive + ['host' => ShopHost::class]);

        $services = $container->services();
        $services->set('openreceive.wallet_client', FakeWallet::class)->public();
        $services->set('openreceive.price_provider', StaticPriceProvider::class);
        $services->set('test.fake_swap_provider', FakeSwapProvider::class)->public()->tag('openreceive.swap_provider');
        $services->set('logger', \Psr\Log\NullLogger::class);
        $services->set(ShopHost::class);
        $services->set(PlaceholderHost::class);
        if ($this->withSeams) {
            $services->set('openreceive.runtime_settings', ShopSettings::class);
            $services->set(RecordingRepair::class)->public()->autoconfigure();
        }
    }

    protected function configureRoutes(RoutingConfigurator $routes): void
    {
        if ($this->mountRoutes) {
            $routes->import('.', 'openreceive');
        }
        // One page of the host app that is not OpenReceive's.
        $routes->add('home', '/home')->controller('kernel::home');
    }

    public function home(): Response
    {
        return new Response('home');
    }
}
