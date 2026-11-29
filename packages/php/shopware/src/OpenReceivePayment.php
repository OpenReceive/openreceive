<?php

declare(strict_types=1);

namespace OpenReceive\Shopware;

use Doctrine\DBAL\Connection;
use OpenReceive\Shopware\OpenReceive\Settings;
use OpenReceive\Shopware\Payment\PaymentMethods;
use OpenReceive\Storage\PaymentsSchema;
use Shopware\Core\Framework\Context;
use Shopware\Core\Framework\DataAbstractionLayer\EntityRepository;
use Shopware\Core\Framework\Plugin;
use Shopware\Core\Framework\Plugin\Context\ActivateContext;
use Shopware\Core\Framework\Plugin\Context\DeactivateContext;
use Shopware\Core\Framework\Plugin\Context\InstallContext;
use Shopware\Core\Framework\Plugin\Context\UninstallContext;
use Shopware\Core\Framework\Plugin\Context\UpdateContext;
use Shopware\Core\Framework\Plugin\Util\PluginIdProvider;
use Shopware\Core\System\SystemConfig\SystemConfigService;

/**
 * Bitcoin Lightning (OpenReceive) for Shopware 6.6 and 6.7.
 *
 * Install makes the payment method (off) and the engine's two tables
 * (src/Migration). The method turns on when a wallet code is saved, and
 * off when the plugin is deactivated. Uninstalling with "remove all app
 * data" drops the two tables; the payment method stays, inactive, because
 * orders point at it.
 */
final class OpenReceivePayment extends Plugin
{
    public function install(InstallContext $installContext): void
    {
        $this->paymentMethods()->ensure($this->pluginId($installContext->getContext()), $installContext->getContext());
    }

    public function update(UpdateContext $updateContext): void
    {
        $this->paymentMethods()->ensure($this->pluginId($updateContext->getContext()), $updateContext->getContext());
    }

    public function activate(ActivateContext $activateContext): void
    {
        $context = $activateContext->getContext();
        $methods = $this->paymentMethods();
        $methods->ensure($this->pluginId($context), $context);
        $config = $this->container->get(SystemConfigService::class);
        $configured = $config instanceof SystemConfigService && $config->getString(Settings::NWC_KEY) !== '';
        $methods->setActive($configured, $context);
    }

    public function deactivate(DeactivateContext $deactivateContext): void
    {
        $this->paymentMethods()->setActive(false, $deactivateContext->getContext());
    }

    public function uninstall(UninstallContext $uninstallContext): void
    {
        $this->paymentMethods()->setActive(false, $uninstallContext->getContext());
        if ($uninstallContext->keepUserData()) {
            return;
        }
        $connection = $this->container->get(Connection::class);
        if ($connection instanceof Connection) {
            foreach (PaymentsSchema::dropStatements() as $statement) {
                $connection->executeStatement($statement);
            }
        }
    }

    /**
     * A plugin uploaded as a ZIP brings no vendor/ of its own: Shopware runs
     * `composer require openreceive/shopware-plugin` when it installs it, so
     * the engine and its dependencies resolve against the shop's own locked
     * packages (and `composer remove` when it uninstalls it). A shop that
     * required the plugin with Composer has them already.
     */
    public function executeComposerCommands(): bool
    {
        return true;
    }

    private function paymentMethods(): PaymentMethods
    {
        $repository = $this->container->get('payment_method.repository');
        if (!$repository instanceof EntityRepository) {
            throw new \RuntimeException('Shopware\'s payment_method repository is not available.');
        }
        $salesChannels = $this->container->get('sales_channel.repository');

        return new PaymentMethods($repository, $salesChannels instanceof EntityRepository ? $salesChannels : null);
    }

    private function pluginId(Context $context): string
    {
        $provider = $this->container->get(PluginIdProvider::class);
        if (!$provider instanceof PluginIdProvider) {
            throw new \RuntimeException('Shopware\'s plugin id provider is not available.');
        }

        return $provider->getPluginIdByBaseClass(self::class, $context);
    }
}
