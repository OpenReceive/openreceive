<?php

declare(strict_types=1);

namespace OpenReceive\Shopware\Tests;

use OpenReceive\Server\AuthorizeContext;
use OpenReceive\Shopware\OpenReceive\Grants;
use OpenReceive\Shopware\Subscriber\QuotedCurrencySubscriber;
use OpenReceive\Shopware\Tests\Fixtures\Plugin;
use OpenReceive\Shopware\Tests\Fixtures\Shop;
use PHPUnit\Framework\TestCase;
use Shopware\Core\Checkout\Customer\CustomerEntity;
use Shopware\Core\Framework\DataAbstractionLayer\Search\Criteria;
use Shopware\Core\Framework\Uuid\Uuid;
use Shopware\Core\PlatformRequest;
use Shopware\Core\System\Currency\CurrencyEntity;
use Shopware\Core\System\SalesChannel\Event\SalesChannelProcessCriteriaEvent;
use Shopware\Core\Test\Generator;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\HttpFoundation\Session\Session;
use Symfony\Component\HttpFoundation\Session\Storage\MockArraySessionStorage;

/** Who may pay an order, and what the engine is told it costs. */
final class HostTest extends TestCase
{
    private Plugin $plugin;

    protected function setUp(): void
    {
        $this->plugin = new Plugin(Shop::open('sqlite'));
    }

    public function testTheAmountIsTheTransactionsOwnTotalInTheOrdersCurrency(): void
    {
        [$order] = $this->plugin->shop->order();
        $amount = $this->plugin->host->amountFor($order);
        self::assertSame('USD', $amount['currency'] ?? null);
        self::assertSame('23.99', $amount['value'] ?? null);
        self::assertStringStartsWith('Order ', (string) ($amount['description'] ?? ''));
    }

    public function testAnOrderInAustralianDollarsIsQuotedInAustralianDollars(): void
    {
        $shop = $this->plugin->shop;
        $shop->sellIn('AUD');
        self::assertSame(['AUD', 'USD'], $this->plugin->runtime->currencies());
        [$order] = $shop->order(amount: '{"unitPrice":20,"quantity":1,"totalPrice":20,"calculatedTaxes":[]}');
        $amount = $this->plugin->host->amountFor($order);
        self::assertSame(['AUD', '20.00'], [$amount['currency'] ?? null, $amount['value'] ?? null]);
        $answer = $this->plugin->createCheckout($order);
        self::assertSame(201, $answer['status'], json_encode($answer['body']));
        $checkout = $answer['body']['checkout'];
        // The static price is BTC/AUD 80000.00: A$20.00 is 25,000 sats.
        self::assertSame(25_000_000, $checkout['amount_msats']);
        self::assertSame('AUD', $checkout['fiat_quote']['fiat']['currency'] ?? null, json_encode($checkout['fiat_quote'] ?? null));
    }

    public function testACurrencyThePriceFeedsNeverQuoteIsDroppedAndNotOffered(): void
    {
        $shop = $this->plugin->shop;
        $shop->sellIn('KES');
        $shop->sellIn('AUD');
        self::assertSame(['AUD', 'USD'], $this->plugin->runtime->currencies());
        self::assertSame(['KES'], $this->plugin->runtime->unquotedCurrencies());

        $hidden = static function (string $isoCode): bool {
            $currency = new CurrencyEntity();
            $currency->setId(Uuid::randomHex());
            $currency->setIsoCode($isoCode);
            $criteria = new Criteria();
            (new QuotedCurrencySubscriber())->hideInUnquotedCurrency(new SalesChannelProcessCriteriaEvent($criteria, Generator::generateSalesChannelContext(currency: $currency)));

            return $criteria->getFilters() !== [];
        };
        self::assertTrue($hidden('KES'), 'the payment method list leaves OpenReceive out in KES');
        self::assertFalse($hidden('AUD'));
        self::assertFalse($hidden('USD'));
    }

    public function testNoAmountOnceTheOrderNoLongerWaits(): void
    {
        $shop = $this->plugin->shop;
        [$paid] = $shop->order(transactionState: 'paid');
        [$cancelled] = $shop->order(orderState: 'cancelled');
        [$failed] = $shop->order(transactionState: 'failed');
        [$other] = $shop->order(method: $shop->otherMethod);
        [$free] = $shop->order(amount: '{"unitPrice":0,"quantity":1,"totalPrice":0,"calculatedTaxes":[]}');
        foreach (['paid' => $paid, 'cancelled' => $cancelled, 'failed' => $failed, 'another method' => $other, 'zero total' => $free] as $why => $order) {
            self::assertNull($this->plugin->host->amountFor($order), $why);
        }
        self::assertNull($this->plugin->host->amountFor('not-an-id'));
        self::assertNull($this->plugin->host->amountFor(str_repeat('0', 32)));
    }

    public function testTheMethodsNewestTransactionIsTheOneThatCounts(): void
    {
        $shop = $this->plugin->shop;
        [$order, $first] = $shop->order(method: $shop->otherMethod);
        self::assertNull($this->plugin->host->amountFor($order));
        $shop->setTransactionState($first, 'cancelled');
        $shop->transaction($order, 'open', null, '{"unitPrice":12.5,"quantity":1,"totalPrice":12.5,"calculatedTaxes":[]}');
        self::assertSame('12.50', $this->plugin->host->amountFor($order)['value'] ?? null);
    }

    public function testAPayPageGrantAuthorizesThatSessionOnly(): void
    {
        [$order] = $this->plugin->shop->order();
        $granted = self::request();
        Grants::grant($granted, $order);
        self::assertTrue($this->plugin->host->authorize(new AuthorizeContext('checkout.create', $granted, ['reference' => $order])));
        self::assertFalse($this->plugin->host->authorize(new AuthorizeContext('checkout.create', self::request(), ['reference' => $order])));
        [$another] = $this->plugin->shop->order();
        self::assertFalse($this->plugin->host->authorize(new AuthorizeContext('checkout.create', $granted, ['reference' => $another])));
    }

    public function testTheSignedInCustomerMayPayTheirOwnOrder(): void
    {
        $customerId = bin2hex(random_bytes(16));
        [$order] = $this->plugin->shop->order(customerId: $customerId);
        $customer = new CustomerEntity();
        $customer->setId($customerId);
        $theirs = self::request();
        $theirs->attributes->set(PlatformRequest::ATTRIBUTE_SALES_CHANNEL_CONTEXT_OBJECT, Generator::generateSalesChannelContext(customer: $customer));
        self::assertTrue($this->plugin->host->authorize(new AuthorizeContext('payment.check', $theirs, ['reference' => $order])));

        $stranger = new CustomerEntity();
        $stranger->setId(bin2hex(random_bytes(16)));
        $notTheirs = self::request();
        $notTheirs->attributes->set(PlatformRequest::ATTRIBUTE_SALES_CHANNEL_CONTEXT_OBJECT, Generator::generateSalesChannelContext(customer: $stranger));
        self::assertFalse($this->plugin->host->authorize(new AuthorizeContext('payment.check', $notTheirs, ['reference' => $order])));
    }

    public function testAnOrderOfAnotherMethodIsNobodysToPayHere(): void
    {
        $shop = $this->plugin->shop;
        [$order] = $shop->order(method: $shop->otherMethod);
        $request = self::request();
        Grants::grant($request, $order);
        self::assertFalse($this->plugin->host->authorize(new AuthorizeContext('checkout.create', $request, ['reference' => $order])));
    }

    public function testThePayPageIsFoundByTheDeepLinkCodeOnly(): void
    {
        [$order, , $code] = $this->plugin->shop->order();
        self::assertSame($order, $this->plugin->orders->findByDeepLinkCode($code)['id'] ?? null);
        self::assertNull($this->plugin->orders->findByDeepLinkCode(strrev($code)));
        self::assertNull($this->plugin->orders->findByDeepLinkCode('short'));
        self::assertSame(
            'http://shop.example/en/openreceive/pay/' . $code,
            $this->plugin->runtime->payUrl($this->plugin->orders->find($order) ?? []),
        );
    }

    private static function request(): Request
    {
        $request = new Request();
        $request->setSession(new Session(new MockArraySessionStorage()));
        return $request;
    }
}
