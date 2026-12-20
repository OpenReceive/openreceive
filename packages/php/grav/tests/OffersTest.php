<?php

declare(strict_types=1);

namespace OpenReceiveGrav\Tests;

use OpenReceiveGrav\Offer;
use OpenReceiveGrav\Offers;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

final class OffersTest extends TestCase
{
    private static function one(string $markdown, string $route = '/page'): Offer
    {
        $offers = Offers::parse($markdown, $route, 'USD');
        self::assertCount(1, $offers);
        return $offers[0];
    }

    /** What a visitor sees of a page: each tag as «kind». */
    private static function seen(string $markdown): string
    {
        return Offers::replace($markdown, '/page', 'USD', static fn (Offer $offer, bool $alone): string => '«' . $offer->kind . ($alone ? '' : ' inline') . '»');
    }

    public function testReadsTheThreeKindsOfTag(): void
    {
        $button = self::one('[openreceive price="5.00" thanks="See you!"]Buy me a coffee[/openreceive]');
        self::assertSame([Offer::BUTTON, 'Buy me a coffee', '5.00', 'USD', 'See you!'], [$button->kind, $button->name, $button->price, $button->currency, $button->thanks]);
        $file = self::one("[openreceive price=2100 currency=sats file='guide.pdf']The guide[/openreceive]");
        self::assertSame([Offer::FILE, 'The guide', '2,100 sats', 'guide.pdf'], [$file->kind, $file->name, $file->priceText(), $file->file]);
        $paywall = self::one("Intro\n\n[openreceive-paywall price=\"2.00\" currency=eur button=\"Go on\"]\nThe *secret*.\n[/openreceive-paywall]\n\nEnd");
        self::assertSame([Offer::PAYWALL, "The *secret*.", '2.00 EUR', 'Go on'], [$paywall->kind, $paywall->locked, $paywall->priceText(), $paywall->button]);
        self::assertTrue($button->sellable() && $file->sellable() && $paywall->sellable());
    }

    public function testReplacesEachTagAndKeepsTheRestOfThePage(): void
    {
        self::assertSame(
            "A\n«button»\nB «button inline» C\n«paywall»\nD",
            self::seen("A\n[openreceive price=1]x[/openreceive]\nB [openreceive price=1 name=y /] C\n[openreceive-paywall price=1]\nhidden\n[/openreceive-paywall]\nD"),
        );
    }

    /** @return iterable<string, array{string}> */
    public static function pagesWhoseLockedTextMustNeverPrint(): iterable
    {
        yield 'as documented' => ["[openreceive-paywall price=\"2.00\"]\nSECRET\n[/openreceive-paywall]"];
        yield 'never closed' => ["[openreceive-paywall price=\"2.00\"]\nSECRET"];
        yield 'no price' => ["[openreceive-paywall]\nSECRET\n[/openreceive-paywall]"];
        yield 'an unreadable price' => ["[openreceive-paywall price=free]\nSECRET\n[/openreceive-paywall]"];
        yield 'curly quotes' => ["[openreceive-paywall price=“2.00”]\nSECRET\n[/openreceive-paywall]"];
        yield 'capitals' => ["[OpenReceive-Paywall price=\"2.00\"]\nSECRET\n[/OPENRECEIVE-PAYWALL]"];
        yield 'spaces in the brackets' => ["[ openreceive-paywall price=\"2.00\" ]\nSECRET\n[ / openreceive-paywall ]"];
        yield 'no closing bracket' => ["[openreceive-paywall price=\"2.00\"\nSECRET"];
        yield 'closed at once' => ["[openreceive-paywall price=\"2.00\" /]\nSECRET"];
        yield 'attributes over several lines' => ["[openreceive-paywall\n  price=\"2.00\"\n  name=\"Part 2\"\n]\nSECRET\n[/openreceive-paywall]"];
        yield 'another tag inside' => ["[openreceive-paywall price=\"2.00\"]\n[openreceive price=1]x[/openreceive]\nSECRET\n[/openreceive-paywall]"];
        yield 'code inside' => ["[openreceive-paywall price=\"2.00\"]\n```\nSECRET\n```\n[/openreceive-paywall]"];
        yield 'after a lone fence' => ["```\n\n[openreceive-paywall price=\"2.00\"]\nSECRET\n[/openreceive-paywall]"];
        yield 'after a lone backtick' => ["it`s\n[openreceive-paywall price=\"2.00\"]\nSECRET\n[/openreceive-paywall]"];
        yield 'Windows line ends' => ["Hi\r\n\r\n[openreceive-paywall price=\"2.00\"]\r\nSECRET\r\n[/openreceive-paywall]\r\n"];
        yield 'a long text' => ["[openreceive-paywall price=\"2.00\"]\n" . str_repeat("word word word\n", 100000) . "SECRET\n[/openreceive-paywall]"];
        yield 'after a long text' => [str_repeat("word `code` word\n", 50000) . "[openreceive-paywall price=\"2.00\"]\nSECRET\n[/openreceive-paywall]"];
    }

    #[DataProvider('pagesWhoseLockedTextMustNeverPrint')]
    public function testAPaywallFailsClosed(string $markdown): void
    {
        $seen = self::seen($markdown);
        self::assertStringContainsString('«paywall', $seen);
        self::assertStringNotContainsString('SECRET', $seen);
    }

    public function testTagsInCodeAreExamples(): void
    {
        foreach (["```\n[openreceive price=1]x[/openreceive]\n```", "~~~ md\r\n[openreceive-paywall price=1]\r\n~~~\r\n", 'Write `[openreceive price=1]` here', 'Write ``[openreceive-paywall price=1]`` here', 'Write \[openreceive price=1] here', 'An [openreceives] link, or [openreceive.org](https://openreceive.org)', 'The [OpenReceive docs](https://openreceive.org) and [OpenReceive](https://openreceive.org)'] as $markdown) {
            self::assertSame($markdown, self::seen($markdown));
        }
    }

    public function testAPriceThatCannotBeChargedIsNotSold(): void
    {
        foreach (['price="0"', 'price="0.00"', 'price="-5"', 'price="5,00"', 'price="1e3"', 'price="5.001"', 'price="$5"', 'name="x"', 'price="1.5" currency="SATS"', 'price="5.00" currency="XXX"', 'price="5.00" file="../config.yaml"', 'price="5.00" file=".htaccess"'] as $attributes) {
            self::assertFalse(self::one("[openreceive {$attributes}]x[/openreceive]")->sellable(), $attributes);
        }
        foreach (['price="5"', 'price="0.50"', 'price=1234567.89', 'price="1" currency="SAT"', 'price="5.00" currency="aud"'] as $attributes) {
            self::assertTrue(self::one("[openreceive {$attributes}]x[/openreceive]")->sellable(), $attributes);
        }
    }

    public function testWhatAPaymentBuysKeepsItsKey(): void
    {
        $key = static fn (string $markdown, string $route = '/page'): string => self::one($markdown, $route)->key;
        // A dearer paywall or download stays open to those who paid; a button is bought again.
        self::assertSame($key('[openreceive-paywall price=1]a'), $key('[openreceive-paywall price=2 button=x]b'));
        self::assertSame($key('[openreceive price=1 file=a.pdf]A[/openreceive]'), $key('[openreceive price=2 file=a.pdf]New name[/openreceive]'));
        self::assertNotSame($key('[openreceive price=1]A[/openreceive]'), $key('[openreceive price=2]A[/openreceive]'));
        // Another page, name or file is another purchase, unless the author gives both one id.
        self::assertNotSame($key('[openreceive-paywall price=1]a'), $key('[openreceive-paywall price=1]a', '/other'));
        self::assertNotSame($key('[openreceive-paywall price=1 name=x]a'), $key('[openreceive-paywall price=1 name=y]a'));
        self::assertSame($key('[openreceive-paywall price=1 id=members]a'), $key('[openreceive-paywall price=1 id=members]b', '/other'));
        self::assertNotSame($key('[openreceive price=1 id=all file=a.pdf /]'), $key('[openreceive price=1 id=all file=b.pdf /]'));
        self::assertNotSame($key('[openreceive price=1 id=x name=A /]'), $key('[openreceive-paywall price=1 id=x name=A]'));
    }
}
