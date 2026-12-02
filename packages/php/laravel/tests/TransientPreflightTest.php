<?php

declare(strict_types=1);

namespace OpenReceive\Laravel\Tests;

use Illuminate\Contracts\Foundation\Application;
use Illuminate\Support\Facades\Route;
use OpenReceive\Laravel\OpenReceiveServiceProvider;
use OpenReceive\Laravel\Tests\Fixtures\UnreachableWallet;
use OpenReceive\Nwc\ReceiveNwcClient;
use OpenReceive\Server\EagerPreflight;
use Psr\Log\AbstractLogger;
use Psr\Log\LoggerInterface;

/**
 * Under PHP-FPM the production boot check runs on every request. A relay that
 * does not answer (with a cold wallet-info cache) must not turn the host's
 * other pages into 500s: it is logged, and only the OpenReceive routes answer,
 * with a retryable 503.
 */
final class TransientPreflightTest extends TestCase
{
    private UnreachableWallet $unreachable;
    /** @var list<string> */
    private array $logged = [];

    protected function defineOpenReceiveEnvironment(Application $app): void
    {
        $app['env'] = 'production';
        $this->unreachable = new UnreachableWallet();
        $app->singleton(ReceiveNwcClient::class, fn (): ReceiveNwcClient => $this->unreachable);
        $app->make('config')->set('openreceive.eager_preflight', false);
        $app->instance(LoggerInterface::class, new class ($this->logged) extends AbstractLogger {
            /** @param list<string> $lines */
            public function __construct(private array &$lines)
            {
            }

            public function log($level, \Stringable|string $message, array $context = []): void
            {
                $this->lines[] = "{$level}: {$message}";
            }
        });
    }

    protected function defineRoutes($router): void
    {
        Route::get('/home', static fn (): string => 'home');
    }

    public function testAnUnreachableWalletIsLoggedAndOnlyOpenReceiveRoutesAnswer503(): void
    {
        $this->app->make('config')->set('openreceive.eager_preflight', true);
        $provider = new OpenReceiveServiceProvider($this->app);
        self::assertTrue($provider->shouldPreflightEagerly());
        $provider->eagerPreflight();
        self::assertSame(1, $this->unreachable->preflights);
        self::assertCount(1, array_filter($this->logged, static fn (string $line): bool => str_contains($line, 'openreceive.preflight.unavailable')));

        // The next request's boot stands off instead of waiting out the relay again.
        $provider->eagerPreflight();
        self::assertSame(1, $this->unreachable->preflights);

        $this->get('/home')->assertOk()->assertSee('home');

        $response = $this->get('/openreceive/rates');
        $response->assertStatus(503);
        self::assertSame('WALLET_UNAVAILABLE', $response->json('code'));
        self::assertTrue($response->json('retryable'));
        self::assertStringStartsWith('req_', (string) $response->json('request_id'));
        self::assertSame(EagerPreflight::UNAVAILABLE_MESSAGE, $response->json('message'));
    }
}
