<?php

declare(strict_types=1);

namespace OpenReceive\Symfony\Tests;

use Doctrine\DBAL\Connection;
use OpenReceive\Storage\PaymentsSchema;
use OpenReceive\Symfony\Storage\DbalConnection;
use OpenReceive\Symfony\Tests\Fixtures\ShopHost;
use OpenReceive\Symfony\Tests\Fixtures\TestKernel;
use OpenReceive\Testing\FakeWallet;
use PHPUnit\Framework\TestCase as PHPUnitTestCase;
use Symfony\Bundle\FrameworkBundle\KernelBrowser;
use Symfony\Component\Filesystem\Filesystem;

abstract class TestCase extends PHPUnitTestCase
{
    protected string $dir;
    protected ?TestKernel $kernel = null;

    protected function setUp(): void
    {
        $this->dir = sys_get_temp_dir() . '/openreceive-symfony-' . bin2hex(random_bytes(6));
        (new Filesystem())->mkdir($this->dir);
        ShopHost::reset();
    }

    protected function tearDown(): void
    {
        $this->kernel?->shutdown();
        $this->kernel = null;
        (new Filesystem())->remove($this->dir);
    }

    /** @param array<string, mixed> $openreceive */
    protected function boot(array $openreceive = [], string $env = 'test', bool $mountRoutes = true, bool $withSeams = false): TestKernel
    {
        $this->kernel?->shutdown();
        $this->kernel = new TestKernel($env, $this->dir, $openreceive, $mountRoutes, $withSeams);
        $this->kernel->boot();
        return $this->kernel;
    }

    protected function browser(): KernelBrowser
    {
        $browser = new KernelBrowser($this->kernel ?? $this->boot());
        $browser->disableReboot();
        return $browser;
    }

    protected function dbal(): Connection
    {
        $connection = $this->kernel?->getContainer()->get('doctrine.dbal.default_connection');
        \assert($connection instanceof Connection);
        return $connection;
    }

    /** The engine's two tables (what the generated migration does for a host). */
    protected function migrate(): void
    {
        PaymentsSchema::migrate(new DbalConnection($this->dbal()));
    }

    protected function wallet(): FakeWallet
    {
        $wallet = $this->kernel?->getContainer()->get('openreceive.wallet_client');
        \assert($wallet instanceof FakeWallet);
        return $wallet;
    }

    /**
     * @param array<string, mixed> $body
     * @return array{0: int, 1: array<string, mixed>}
     */
    protected function json(KernelBrowser $browser, string $method, string $path, array $body = []): array
    {
        $browser->request($method, $path, [], [], ['CONTENT_TYPE' => 'application/json', 'HTTP_ACCEPT' => 'application/json'], $body === [] ? null : json_encode($body, JSON_THROW_ON_ERROR));
        $response = $browser->getResponse();
        $decoded = json_decode((string) $response->getContent(), true);
        return [$response->getStatusCode(), is_array($decoded) ? $decoded : []];
    }
}
