<?php

declare(strict_types=1);

namespace Symfony\Component\DependencyInjection\Loader\Configurator;

use OpenReceive\Symfony\EngineFactory;
use OpenReceive\Symfony\SettlementRepair;
use OpenReceive\SyliusPlugin\Command\ConfigureCommand;
use OpenReceive\SyliusPlugin\Command\DoctorMethodLine;
use OpenReceive\SyliusPlugin\Command\TestInvoiceCommand;
use OpenReceive\SyliusPlugin\Gateway\GatewayConfigurationType;
use OpenReceive\SyliusPlugin\Gateway\GatewaySettings;
use OpenReceive\SyliusPlugin\Gateway\WalletCheck;
use OpenReceive\SyliusPlugin\OpenReceive\Completion;
use OpenReceive\SyliusPlugin\OpenReceive\Host;
use OpenReceive\SyliusPlugin\OpenReceiveSyliusPlugin;
use OpenReceive\SyliusPlugin\Payment\QuotedCurrencyPaymentMethodsResolver;
use OpenReceive\SyliusPlugin\PaymentRequest\CapturePaymentRequest;
use OpenReceive\SyliusPlugin\PaymentRequest\CapturePaymentRequestHandler;
use OpenReceive\SyliusPlugin\PaymentRequest\CommandProvider;
use OpenReceive\SyliusPlugin\PaymentRequest\StatusPaymentRequest;
use OpenReceive\SyliusPlugin\PaymentRequest\StatusPaymentRequestHandler;
use OpenReceive\SyliusPlugin\Shop\CheckoutExtension;
use OpenReceive\SyliusPlugin\Shop\CheckoutView;
use OpenReceive\SyliusPlugin\Shop\PayPageResponseProvider;
use Sylius\Bundle\PaymentBundle\CommandProvider\ActionsCommandProvider;
use Sylius\Component\Payment\Model\PaymentRequestInterface;

return static function (ContainerConfigurator $container): void {
    $services = $container->services();
    $gateway = ['gateway_factory' => OpenReceiveSyliusPlugin::GATEWAY];

    // The engine's host and how a settlement completes the order.
    $services->set(Completion::class)
        ->args([
            service('doctrine'),
            param('sylius.model.order.class'),
            service('sylius_abstraction.state_machine'),
            service('sylius.repository.payment_request'),
            service(EngineFactory::class),
            service('logger')->nullOnInvalid(),
        ])
        ->tag(SettlementRepair::TAG);
    $services->set(Host::class)
        ->args([service(Completion::class), service('security.token_storage')->nullOnInvalid()])
        ->public();

    // The codes and currencies the engine reads, from the payment method.
    $services->set('openreceive.runtime_settings', GatewaySettings::class)
        ->args([
            service('doctrine'),
            param('sylius.model.payment_method.class'),
            param('sylius.model.channel.class'),
            service('logger')->nullOnInvalid(),
        ]);
    $services->alias(GatewaySettings::class, 'openreceive.runtime_settings');

    // Checkout leaves OpenReceive out in a currency the price feeds never quote.
    $services->set(QuotedCurrencyPaymentMethodsResolver::class)
        ->decorate('sylius.resolver.payment_methods')
        ->args([service('.inner')]);

    // The admin's gateway configuration form.
    $services->set(WalletCheck::class)
        ->args([service('openreceive.wallet_client')->nullOnInvalid()]);
    $services->set(GatewayConfigurationType::class)
        ->args([service(WalletCheck::class)])
        ->tag('form.type')
        ->tag('sylius.gateway_configuration_type', ['type' => OpenReceiveSyliusPlugin::GATEWAY, 'label' => OpenReceiveSyliusPlugin::GATEWAY_LABEL]);

    // Payment requests: capture shows the pay page, status answers on return.
    $services->set('openreceive_sylius.command_provider', ActionsCommandProvider::class)
        ->args([tagged_locator('openreceive_sylius.command_provider.action', indexAttribute: 'action')])
        ->tag('sylius.payment_request.command_provider', $gateway);
    $services->set('openreceive_sylius.command_provider.capture', CommandProvider::class)
        ->args([PaymentRequestInterface::ACTION_CAPTURE, CapturePaymentRequest::class])
        ->tag('openreceive_sylius.command_provider.action', ['action' => PaymentRequestInterface::ACTION_CAPTURE]);
    $services->set('openreceive_sylius.command_provider.status', CommandProvider::class)
        ->args([PaymentRequestInterface::ACTION_STATUS, StatusPaymentRequest::class])
        ->tag('openreceive_sylius.command_provider.action', ['action' => PaymentRequestInterface::ACTION_STATUS]);

    $services->set(CapturePaymentRequestHandler::class)
        ->args([service('sylius.provider.payment_request'), service('sylius_abstraction.state_machine')])
        ->tag('messenger.message_handler', ['bus' => 'sylius.payment_request.command_bus']);
    $services->set(StatusPaymentRequestHandler::class)
        ->args([service('sylius.provider.payment_request'), service('sylius_abstraction.state_machine'), service(Completion::class)])
        ->tag('messenger.message_handler', ['bus' => 'sylius.payment_request.command_bus']);

    // The shop: the pay page and the checkout on the thank-you page.
    $services->set(CheckoutView::class)
        ->args([service(EngineFactory::class), service(Completion::class), service('assets.packages')->nullOnInvalid()]);
    $services->set(PayPageResponseProvider::class)
        ->args([service('twig'), service(CheckoutView::class), service('sylius_shop.provider.order_pay.after_pay_url')->nullOnInvalid()])
        ->tag('sylius.payment_request.provider.http_response', $gateway);
    $services->set(CheckoutExtension::class)
        ->args([service(CheckoutView::class), service('request_stack')])
        ->tag('twig.extension');

    $services->set(ConfigureCommand::class)
        ->args([
            service(GatewaySettings::class),
            service(WalletCheck::class),
            service('sylius.factory.payment_method'),
            service('sylius.repository.channel'),
            service('sylius.repository.locale'),
            service('doctrine'),
            param('sylius.model.payment_method.class'),
        ])
        ->tag('console.command');
    $services->set(DoctorMethodLine::class)
        ->args([service(GatewaySettings::class)])
        ->tag('kernel.event_listener', ['event' => 'console.terminate']);

    $services->set(TestInvoiceCommand::class)
        ->args([service(EngineFactory::class), service(Completion::class), service(Host::class)])
        ->tag('console.command');
};
