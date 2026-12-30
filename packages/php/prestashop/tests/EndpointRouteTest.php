<?php

declare(strict_types=1);

namespace PrestaShop\Module\OpenReceive\Tests;

use PHPUnit\Framework\TestCase;
use PrestaShop\Module\OpenReceive\Endpoint;

/**
 * The address a checkout route is handed to the engine at. The route comes
 * in one `path` parameter, so the query a GET carries (GET /rates with its
 * `currencies`) is the rest of that value, and reaches the engine with it.
 */
final class EndpointRouteTest extends TestCase
{
    public function testARoutesQueryReachesTheEngine(): void
    {
        $this->assertSame('http://localhost/openreceive/rates?currencies=EUR,USD', Endpoint::engineUri('/rates?currencies=EUR,USD'));
        $this->assertSame('http://localhost/openreceive/rates?currencies=aud', Endpoint::engineUri('/rates?currencies=aud'));
        $this->assertSame('http://localhost/openreceive/rates', Endpoint::engineUri('/rates'));
        $this->assertSame('http://localhost/openreceive/rates', Endpoint::engineUri('/rates?'));
        $this->assertSame('http://localhost/openreceive/payments/check', Endpoint::engineUri('/payments/check'));
        $this->assertSame('http://localhost/openreceive/checkouts/prepare', Endpoint::engineUri('/checkouts/prepare'));
    }

    public function testWhatIsNotShapedLikeARouteIsNotFound(): void
    {
        $refused = [
            '', '/', 'rates', '/rates/', '/Rates', '/../admin', '//evil.example/rates', '/a/b/c/d',
            '/rates?currencies=EUR&next=1', '/rates?currencies=EUR#top', '/rates?currencies=EUR USD', '/rates?currencies=%45UR',
            '/rates?currencies=<script>', '/rates?a?b', "/rates?currencies=EUR\n",
        ];
        foreach ($refused as $path) {
            $this->assertNull(Endpoint::engineUri($path), var_export($path, true));
        }
    }
}
