<?php

declare(strict_types=1);

namespace OpenReceive\SyliusPlugin\Gateway;

use Doctrine\ORM\EntityManagerInterface;
use Doctrine\Persistence\ManagerRegistry;
use OpenReceive\Symfony\RuntimeSettings;
use OpenReceive\SyliusPlugin\OpenReceiveSyliusPlugin;
use Psr\Log\LoggerInterface;
use Psr\Log\NullLogger;
use Sylius\Component\Core\Model\ChannelInterface;
use Sylius\Component\Payment\Model\PaymentMethodInterface;

/**
 * The engine's codes and currencies from the shop's own data.
 *
 * The codes are the gateway configuration of the first enabled
 * "Bitcoin Lightning (OpenReceive)" payment method (by position) that has a
 * wallet code. Sylius encrypts gateway configurations in the database with
 * its payment encryption key, and decrypts them when Doctrine loads them.
 * Without such a method, NWC_URI and LSC_URI_* from the environment apply.
 * One shop has one wallet: every OpenReceive method pays into it.
 *
 * The currencies are the bundle's price_currencies plus every channel's
 * base currency, the currency Sylius charges an order in.
 */
final class GatewaySettings implements RuntimeSettings
{
    /** Gateway configuration key => the engine's environment name. */
    public const CODES = [
        'nwc_uri' => 'NWC_URI',
        'lsc_uri_primary' => 'LSC_URI_PRIMARY',
        'lsc_uri_backup' => 'LSC_URI_BACKUP',
    ];

    /**
     * @param class-string<PaymentMethodInterface> $paymentMethodClass
     * @param class-string<ChannelInterface> $channelClass
     */
    public function __construct(
        private readonly ManagerRegistry $registry,
        private readonly string $paymentMethodClass,
        private readonly string $channelClass,
        private readonly LoggerInterface $logger = new NullLogger(),
    ) {
    }

    public function environment(array $env): array
    {
        $codes = $this->codes();
        if (($codes['nwc_uri'] ?? '') === '') {
            return $env;
        }
        // The method's codes are one set: its swap codes replace the
        // environment's, and a method without them has no swaps.
        foreach (self::CODES as $key => $name) {
            $env[$name] = $codes[$key] ?? '';
        }
        return $env;
    }

    public function priceCurrencies(array $configured): array
    {
        $currencies = $configured;
        try {
            foreach ($this->manager($this->channelClass)->getRepository($this->channelClass)->findAll() as $channel) {
                $code = $channel instanceof ChannelInterface ? $channel->getBaseCurrency()?->getCode() : null;
                if (is_string($code) && $code !== '') {
                    $currencies[] = strtoupper($code);
                }
            }
        } catch (\Throwable $error) {
            $this->logger->warning('OpenReceive could not read the channels\' currencies: ' . $error->getMessage());
        }
        return array_values(array_unique($currencies));
    }

    /**
     * The codes of the payment method that pays, decrypted; empty when no
     * enabled OpenReceive method has a wallet code.
     *
     * @return array<string, string>
     */
    public function codes(): array
    {
        try {
            $methods = $this->manager($this->paymentMethodClass)->createQueryBuilder()
                ->select('m', 'g')
                ->from($this->paymentMethodClass, 'm')
                ->innerJoin('m.gatewayConfig', 'g')
                ->where('g.factoryName = :factory')
                ->andWhere('m.enabled = true')
                ->setParameter('factory', OpenReceiveSyliusPlugin::GATEWAY)
                ->orderBy('m.position', 'ASC')
                ->addOrderBy('m.id', 'ASC')
                ->getQuery()
                ->getResult();
        } catch (\Throwable $error) {
            // Before the database exists (cache:warmup in a build), there is nothing to read.
            $this->logger->warning('OpenReceive could not read its payment methods: ' . $error->getMessage());
            return [];
        }
        foreach (is_array($methods) ? $methods : [] as $method) {
            $config = $method instanceof PaymentMethodInterface ? ($method->getGatewayConfig()?->getConfig() ?? []) : [];
            $codes = [];
            foreach (array_keys(self::CODES) as $key) {
                $codes[$key] = is_string($config[$key] ?? null) ? trim($config[$key]) : '';
            }
            if ($codes['nwc_uri'] !== '') {
                return $codes;
            }
        }
        return [];
    }

    private function manager(string $class): EntityManagerInterface
    {
        $manager = $this->registry->getManagerForClass($class);
        if (!$manager instanceof EntityManagerInterface) {
            throw new \RuntimeException("No Doctrine entity manager handles {$class}.");
        }
        return $manager;
    }
}
