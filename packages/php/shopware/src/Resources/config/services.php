<?php

declare(strict_types=1);

use Doctrine\DBAL\Connection;
use OpenReceive\Shopware\Command\ConfigureCommand;
use OpenReceive\Shopware\Command\DoctorCommand;
use OpenReceive\Shopware\Command\ReconcileCommand;
use OpenReceive\Shopware\Command\TestInvoiceCommand;
use OpenReceive\Shopware\OpenReceive\CodeGuard;
use OpenReceive\Shopware\OpenReceive\Endpoint;
use OpenReceive\Shopware\OpenReceive\Host;
use OpenReceive\Shopware\OpenReceive\Orders;
use OpenReceive\Shopware\OpenReceive\Runtime;
use OpenReceive\Shopware\OpenReceive\Settings;
use OpenReceive\Shopware\OpenReceive\Settlement;
use OpenReceive\Shopware\OpenReceive\ShopwareTransactionStates;
use OpenReceive\Shopware\OpenReceive\TransactionStates;
use OpenReceive\Shopware\Payment\LightningPaymentHandler;
use OpenReceive\Shopware\Payment\PaymentMethods;
use OpenReceive\Shopware\ScheduledTask\ReconcileTask;
use OpenReceive\Shopware\ScheduledTask\ReconcileTaskHandler;
use OpenReceive\Shopware\Storefront\Controller\OpenReceiveController;
use OpenReceive\Shopware\Subscriber\CodeSettingsSubscriber;
use OpenReceive\Shopware\Subscriber\QuotedCurrencySubscriber;
use Shopware\Core\Checkout\Order\Aggregate\OrderTransaction\OrderTransactionStateHandler;
use Shopware\Core\System\StateMachine\StateMachineRegistry;
use Shopware\Core\System\SystemConfig\SystemConfigService;
use Shopware\Storefront\Page\GenericPageLoader;
use Symfony\Component\DependencyInjection\Loader\Configurator\ContainerConfigurator;

use function Symfony\Component\DependencyInjection\Loader\Configurator\param;
use function Symfony\Component\DependencyInjection\Loader\Configurator\service;

return static function (ContainerConfigurator $container): void {
    $services = $container->services();

    // Shopware's own DBAL connection everywhere: the settlement transaction
    // and the DAL writes onPaid makes share it.
    $services->set(Orders::class)->args([service(Connection::class)]);
    $services->set(ShopwareTransactionStates::class)
        ->args([service(OrderTransactionStateHandler::class), service('order_transaction.repository'), service(StateMachineRegistry::class)]);
    $services->alias(TransactionStates::class, ShopwareTransactionStates::class);
    $services->set(Settlement::class)
        ->args([service(Orders::class), service(TransactionStates::class), service('logger')]);
    $services->set(Host::class)->args([service(Orders::class), service(Settlement::class)]);
    $services->set(Settings::class)->args([service(SystemConfigService::class), param('kernel.secret')]);
    // A queue worker keeps its services between messages: it resets this one
    // after each, so a wallet code changed in the admin reaches the next task.
    $services->set(Runtime::class)
        ->args([service(Connection::class), service(Settings::class), service(Host::class), service(Orders::class), service('logger')])
        ->tag('kernel.reset', ['method' => 'reset']);
    $services->set(Endpoint::class)->args([service(Runtime::class), service('logger')]);
    $services->set(PaymentMethods::class)
        ->args([service('payment_method.repository'), service('sales_channel.repository')]);

    $services->set(CodeGuard::class)
        ->factory([CodeGuard::class, 'forRuntime'])
        ->args([param('kernel.secret'), service(Runtime::class)]);
    $services->set(CodeSettingsSubscriber::class)
        ->args([service(CodeGuard::class), service(Runtime::class), service(PaymentMethods::class)])
        ->tag('kernel.event_subscriber');
    $services->set(QuotedCurrencySubscriber::class)
        ->tag('kernel.event_subscriber');

    $services->set(LightningPaymentHandler::class)
        ->args([service(Runtime::class), service(Orders::class), service(Settlement::class), service('logger')])
        ->tag('shopware.payment.method');

    $services->set(OpenReceiveController::class)
        ->args([service(Orders::class), service(Settlement::class), service(Endpoint::class), service(GenericPageLoader::class), service(Runtime::class)])
        ->public()
        ->call('setContainer', [service('service_container')])
        ->tag('controller.service_arguments');

    $services->set(ConfigureCommand::class)
        ->args([service(Runtime::class), service(PaymentMethods::class)])
        ->tag('console.command');
    $services->set(DoctorCommand::class)
        ->args([service(Runtime::class), service(PaymentMethods::class), param('kernel.project_dir') . '/public'])
        ->tag('console.command');
    $services->set(ReconcileCommand::class)
        ->args([service(Runtime::class), service(Settlement::class)])
        ->tag('console.command');
    $services->set(TestInvoiceCommand::class)
        ->args([service(Runtime::class), service(Endpoint::class), service(Host::class)])
        ->tag('console.command');

    $services->set(ReconcileTask::class)->tag('shopware.scheduled.task');
    $services->set(ReconcileTaskHandler::class)
        ->args([service('scheduled_task.repository'), service('logger'), service(Runtime::class), service(Settlement::class), service('logger')])
        ->tag('messenger.message_handler');
};
