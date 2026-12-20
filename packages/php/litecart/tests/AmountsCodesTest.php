<?php

declare(strict_types=1);

namespace OpenReceiveLiteCart\Tests;

use OpenReceive\Rates\StaticPriceProvider;
use OpenReceive\Server\Service;
use OpenReceive\Testing\FakeWallet;
use OpenReceiveLiteCart\Amounts;
use OpenReceiveLiteCart\Codes;
use OpenReceiveLiteCart\Runtime;
use OpenReceiveLiteCart\ShopFile;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

/** What an order owes as an exact decimal, the sealed codes, and the file that holds their key. */
final class AmountsCodesTest extends TestCase
{
    /** @return iterable<string, array{0: string, 1: string, 2: int, 3: string}> */
    public static function orders(): iterable
    {
        yield 'the main currency' => ['13.2000', '1.000000', 2, '13.20'];
        yield 'a second currency' => ['13.2000', '1.173000', 2, '11.25'];
        yield 'a half rounds up' => ['10.0050', '1.000000', 2, '10.01'];
        yield 'no decimals' => ['13.2000', '0.006700', 0, '1970'];
        yield 'three decimals' => ['7.0000', '3.250000', 3, '2.154'];
        // A FLOAT column keeps about seven digits, and shows 12345.68 as this.
        yield 'a large total in a FLOAT column' => ['12345.6797', '1.000000', 2, '12345.68'];
        yield 'a free order' => ['0.0000', '1.000000', 2, '0.00'];
        yield 'an order with a credit on it' => ['-4.0000', '1.000000', 2, '0.00'];
    }

    #[DataProvider('orders')]
    public function testAnOrderOwesWhatLiteCartShows(string $total, string $rate, int $decimals, string $due): void
    {
        $this->assertSame($due, Amounts::due($total, $rate, $decimals));
        $this->assertSame((float) $due > 0, Amounts::isPositive($due));
    }

    public function testTheSameAmountIsTheSameWithMoreZeros(): void
    {
        $this->assertTrue(Amounts::same('13.20', '13.2'));
        $this->assertTrue(Amounts::same('1970', '1970.00'));
        $this->assertFalse(Amounts::same('13.20', '13.21'));
    }

    public function testAnAmountOrRateThatIsNoDecimalIsRefused(): void
    {
        foreach ([['1e3', '1'], ['', '1'], ['1,00', '1'], ['1.00', '0.000000'], ['1.00', '-1'], ['1.00', 'abc']] as [$total, $rate]) {
            try {
                Amounts::due($total, $rate, 2);
                $this->fail("accepted {$total} at {$rate}");
            } catch (\InvalidArgumentException) {
                $this->addToAssertionCount(1);
            }
        }
    }

    public function testCodesOpenOnlyUnderTheSameKey(): void
    {
        $code = 'nostr+walletconnect://' . str_repeat('ab', 32) . '?relay=wss%3A%2F%2Frelay.example&secret=' . str_repeat('cd', 32);
        $sealed = Codes::seal($code, 'key-one');
        $this->assertStringStartsWith('v1:', $sealed);
        $this->assertStringNotContainsString('walletconnect', $sealed);
        $this->assertNotSame($sealed, Codes::seal($code, 'key-one'), 'each seal takes a new nonce');
        $this->assertSame($code, Codes::open($sealed, 'key-one'));
        $this->assertNull(Codes::open($sealed, 'key-two'));
        $this->assertNull(Codes::open($sealed, ''), 'a shop that lost its key file');
        $this->assertNull(Codes::open($code, 'key-one'));
        $this->assertNull(Codes::open('v1:not-base64!', 'key-one'));
        $this->assertNull(Codes::open('v1:' . base64_encode('short'), 'key-one'));
    }

    public function testACodeIsNeverSealedWithoutAKey(): void
    {
        $this->expectException(\InvalidArgumentException::class);
        Codes::seal('nostr+walletconnect://x', '');
    }

    public function testTheKeyFileKeepsOneKeyAndTheShopsAddress(): void
    {
        $folder = sys_get_temp_dir() . '/or-litecart-' . bin2hex(random_bytes(6));
        mkdir($folder);
        $path = $folder . '/openreceive.inc.php';
        try {
            $file = new ShopFile($path);
            $this->assertSame('', $file->key());
            $this->assertSame('', $file->url());
            $file->rememberUrl('https://shop.example/store/');
            $key = $file->ensureKey();
            $this->assertMatchesRegularExpression('/\A[0-9a-f]{64}\z/', $key);
            $this->assertSame($key, (new ShopFile($path))->ensureKey(), 'a key is never replaced');
            $file->rememberUrl('https://shop.example/');
            $this->assertSame([$key, 'https://shop.example/'], [$file->key(), $file->url()]);
            $this->assertSame(0600, fileperms($path) & 0777);
            $this->assertSame([], glob($folder . '/or-*'), 'no temporary file is left');
            // What a browser gets: the first line ends the script before the values.
            exec(escapeshellarg(PHP_BINARY) . ' ' . escapeshellarg($path), $output);
            $this->assertSame([], $output);

            foreach (['shop.example/', 'https://shop.example', "https://shop.example/\n", 'javascript:alert(1)/', 'https://a b/'] as $bad) {
                try {
                    $file->rememberUrl($bad);
                    $this->fail("accepted {$bad}");
                } catch (\InvalidArgumentException) {
                    $this->addToAssertionCount(1);
                }
            }

            file_put_contents($path, 'damaged');
            $this->expectException(\RuntimeException::class);
            $file->ensureKey();
        } finally {
            array_map(unlink(...), glob($folder . '/*') ?: []);
            rmdir($folder);
        }
    }

    public function testAnOrderInAustralianDollarsIsQuotedInAustralianDollars(): void
    {
        $amount = ['currency' => 'AUD', 'value' => Amounts::due('13.2000', '0.660000', 2)];
        $quote = (new Service(new FakeWallet(), new StaticPriceProvider(), [], ['AUD']))->prepareCheckout(['amount' => $amount]);
        // The static price is BTC/AUD 80000.00: A$20.00 is 25,000 sats.
        $this->assertSame(25_000_000, $quote['amount_msats']);
        $this->assertSame(['currency' => 'AUD', 'value' => '20.00'], $quote['fiat_quote']['fiat']);
    }

    public function testACurrencyThePriceFeedsNeverQuoteIsNotOffered(): void
    {
        $this->assertFalse(Runtime::quoted('KES'));
        $this->assertTrue(Runtime::quoted('AUD'));
        $this->assertTrue(Runtime::quoted('usd'));
    }
}
