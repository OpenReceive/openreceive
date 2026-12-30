<?php

declare(strict_types=1);

namespace OpenReceive\Symfony;

use OpenReceive\Host;
use OpenReceive\Storage\PaymentsSchema;
use OpenReceive\Symfony\Command\DoctorCommand;
use OpenReceive\Symfony\Command\InstallCommand;
use OpenReceive\Symfony\Command\NotificationsCommand;
use OpenReceive\Symfony\Command\ReconcileCommand;
use OpenReceive\Symfony\Command\SkillsCommand;
use OpenReceive\Symfony\EventListener\EagerPreflightListener;
use OpenReceive\Symfony\Http\OpenReceiveController;
use OpenReceive\Symfony\Routing\OpenReceiveRouteLoader;
use OpenReceive\Symfony\Storage\DbalConnection;
use OpenReceive\Symfony\Storage\SchemaFilter;
use Symfony\Component\Config\Definition\Configurator\DefinitionConfigurator;
use Symfony\Component\DependencyInjection\Compiler\CompilerPassInterface;
use Symfony\Component\DependencyInjection\ContainerBuilder;
use Symfony\Component\DependencyInjection\Loader\Configurator\ContainerConfigurator;
use Symfony\Component\HttpKernel\Bundle\AbstractBundle;

use function Symfony\Component\DependencyInjection\Loader\Configurator\param;
use function Symfony\Component\DependencyInjection\Loader\Configurator\service;
use function Symfony\Component\DependencyInjection\Loader\Configurator\service_locator;
use function Symfony\Component\DependencyInjection\Loader\Configurator\tagged_iterator;

/**
 * OpenReceive for Symfony: the PSR-15 engine mounted under one prefix, over
 * the app's own Doctrine DBAL connection, with the host's authorize /
 * amountFor / onPaid in one service. https://openreceive.org/guides/quickstart-symfony
 */
final class OpenReceiveBundle extends AbstractBundle
{
    protected string $extensionAlias = 'openreceive';

    public function configure(DefinitionConfigurator $definition): void
    {
        $definition->rootNode()
            ->children()
                ->scalarNode('host')
                    ->info('Your OpenReceive\Host service (its id, usually the class name): authorize / amountFor / onPaid.')
                    ->defaultValue('App\OpenReceive\Host')
                ->end()
                ->scalarNode('connection')
                    ->info('The Doctrine DBAL connection whose openreceive_payments / openreceive_meta tables the engine owns.')
                    ->defaultValue('default')
                ->end()
                ->scalarNode('route_prefix')
                    ->info('Where the routes mount: POST /openreceive/checkouts, GET /openreceive/rates, ... The browser packages default to the same prefix.')
                    ->defaultValue('openreceive')
                ->end()
                ->arrayNode('price_currencies')
                    ->info('Fiat currencies GET /openreceive/rates quotes and amountFor may price in.')
                    ->scalarPrototype()->end()
                    ->defaultValue(['USD'])
                ->end()
                ->variableNode('rate_limiting')
                    ->info('The per-IP invoice cap: false (default), true, or {limit_per_hour: 60, limit_per_day: 500}.')
                    ->defaultFalse()
                ->end()
                ->variableNode('opportunistic_reconcile')
                    ->info('Settlement discovery on the request path through the durable gate: true (default), false when a worker owns scanning, or {min_interval_seconds: 5}.')
                    ->defaultTrue()
                ->end()
                ->scalarNode('cache_pool')
                    ->info('PSR-6 pool for the wallet info and the price/swap catalogs between requests. null disables.')
                    ->defaultValue('cache.app')
                ->end()
                ->scalarNode('nwc_uri')
                    ->info("The receive-only NWC code. Leave unset to read NWC_URI from the environment; never a literal here: '%env(NWC_URI)%'.")
                    ->defaultNull()
                ->end()
                ->scalarNode('lsc_uri_primary')->defaultNull()->end()
                ->scalarNode('lsc_uri_backup')->defaultNull()->end()
                ->booleanNode('allow_spend_capable_wallet')
                    ->info('The wallet preflight fails closed when the code advertises spend methods; this is the explicit override.')
                    ->defaultFalse()
                ->end()
                ->integerNode('wallet_info_cache_seconds')
                    ->info("How long the wallet's info event is remembered, so a checkout costs one relay round trip, not two. 0 disables.")
                    ->defaultValue(600)
                ->end()
                ->booleanNode('eager_preflight')
                    ->info('In prod, check the wallet on the first web request so a bad NWC_URI shows at once, not at the first checkout.')
                    ->defaultTrue()
                ->end()
            ->end();
    }

    /** @param array<string, mixed> $config */
    public function loadExtension(array $config, ContainerConfigurator $container, ContainerBuilder $builder): void
    {
        $builder->setParameter('openreceive.host', (string) $config['host']);
        $services = $container->services();

        $services->set('openreceive.connection', DbalConnection::class)
            ->args([service(sprintf('doctrine.dbal.%s_connection', $config['connection']))]);
        $services->alias(DbalConnection::class, 'openreceive.connection');

        $locator = [
            'host' => service(Host::class),
            'connection' => service('openreceive.connection'),
            'wallet_client' => service('openreceive.wallet_client')->nullOnInvalid(),
            'price_provider' => service('openreceive.price_provider')->nullOnInvalid(),
            'runtime_settings' => service('openreceive.runtime_settings')->nullOnInvalid(),
            'logger' => service('logger')->nullOnInvalid(),
        ];
        if (is_string($config['cache_pool']) && $config['cache_pool'] !== '') {
            $locator['cache'] = service($config['cache_pool'])->nullOnInvalid();
        }
        $services->set(EngineFactory::class)
            ->args([$config, service_locator($locator), tagged_iterator('openreceive.swap_provider')])
            // A kernel that serves many requests, or a Messenger worker, builds the engine afresh for each.
            ->tag('kernel.reset', ['method' => 'reset']);

        $services->set(OpenReceiveController::class)
            ->args([service(EngineFactory::class)])
            ->tag('controller.service_arguments');

        $services->set('openreceive.route_loader', OpenReceiveRouteLoader::class)
            ->args(['/' . trim((string) $config['route_prefix'], '/'), param('kernel.environment')])
            ->tag('routing.loader');

        $services->set('openreceive.schema_filter', SchemaFilter::class)
            ->args([[PaymentsSchema::DEFAULT_TABLE, PaymentsSchema::DEFAULT_META_TABLE]])
            ->tag('doctrine.dbal.schema_filter', ['connection' => $config['connection']]);

        $services->set(DoctorCommand::class)
            ->args([service(EngineFactory::class), service('router')->nullOnInvalid()])
            ->tag('console.command');
        $services->set(ReconcileCommand::class)
            ->args([service(EngineFactory::class), tagged_iterator(SettlementRepair::TAG)])
            ->tag('console.command');
        $services->set(NotificationsCommand::class)->args([service(EngineFactory::class)])->tag('console.command');
        $builder->registerForAutoconfiguration(SettlementRepair::class)->addTag(SettlementRepair::TAG);
        $services->set(InstallCommand::class)->args([param('kernel.project_dir')])->tag('console.command');
        $services->set(SkillsCommand::class)->tag('console.command');

        if ($config['eager_preflight'] === true) {
            $services->set(EagerPreflightListener::class)
                ->args([service(EngineFactory::class), param('kernel.environment')])
                ->tag('kernel.event_listener', ['event' => 'kernel.request', 'priority' => 0]);
        }
    }

    public function build(ContainerBuilder $container): void
    {
        $container->addCompilerPass(new class implements CompilerPassInterface {
            /**
             * The host is your own service. Use it when the app registered it
             * (autowiring does, under App\); otherwise register the class
             * autowired, so its constructor may still take dependencies.
             */
            public function process(ContainerBuilder $container): void
            {
                $id = $container->getParameter('openreceive.host');
                \assert(is_string($id));
                if ($container->has($id)) {
                    $container->setAlias(Host::class, $id)->setPublic(true);
                    return;
                }
                if (!class_exists($id)) {
                    $container->register(Host::class, MissingHost::class)->setArguments([$id])->setPublic(true);
                    return;
                }
                $container->register(Host::class, $id)->setAutowired(true)->setPublic(true);
            }
        });
    }
}
