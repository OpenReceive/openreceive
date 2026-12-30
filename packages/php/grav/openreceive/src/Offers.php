<?php

declare(strict_types=1);

namespace OpenReceiveGrav;

use OpenReceive\Rates\Rates;

/**
 * Finds the tags in a page's Markdown:
 *
 *   [openreceive price="5.00"]Buy me a coffee[/openreceive]
 *   [openreceive price="5.00" file="guide.pdf"]The guide[/openreceive]
 *   [openreceive-paywall price="2.00"] … [/openreceive-paywall]
 *
 * The plugin reads them itself, with no shortcode plugin: were that plugin off
 * for a page, the text behind a paywall would print as written. For the same
 * reason a paywall fails closed. One with a mistake in it stays locked, and one
 * that is never closed locks the rest of the page.
 *
 * Tags inside code (fenced or between backticks) are an example, not a tag.
 * Pure, so it is tested without a Grav site.
 */
final class Offers
{
    private const PAYWALL_END = '~\[\s*/\s*openreceive-paywall\s*\]~i';

    /**
     * Code first, so a tag inside it is never reached; then a tag's opening. A
     * backslash before a tag makes it plain text, and [OpenReceive docs](…) is
     * a link: a button's tag has attributes. A paywall's opening counts
     * even without its own closing bracket: it then locks the rest of the page.
     */
    private const SCAN = '~
        (?P<code> ^[ ]{0,3}(?P<fence>`{3,}|\~{3,})[^\n]*\n .*? ^[ ]{0,3}(?P=fence)[`\~]*[ \t\r]*$ | (?<!`)(?P<ticks>`+)(?!`) [^\n]*? (?<!`)(?P=ticks)(?!`) )
        | (?<!\\\\) \[\s*openreceive (?P<paywall>-paywall)? (?(paywall)(?![a-z0-9_-])|(?=\s[^\]]*=)) (?P<attributes>[^\]]*?) (?: (?P<closed>/?) \] | (?(paywall)\z|(?!)) )
    ~imsx';

    /**
     * Every offer on a page, in order.
     *
     * @return list<Offer>
     */
    public static function parse(string $markdown, string $route, string $currency): array
    {
        $offers = [];
        self::replace($markdown, $route, $currency, static function (Offer $offer) use (&$offers): string {
            $offers[] = $offer;
            return '';
        });
        return $offers;
    }

    /**
     * The Markdown with every tag replaced by what $put returns for it. The
     * text behind a paywall goes with its tag.
     *
     * @param callable(Offer, bool): string $put given each offer, and whether its tag stands on lines of its own
     */
    public static function replace(string $markdown, string $route, string $currency, callable $put): string
    {
        $result = '';
        $at = 0;
        /** @var array<string, Offer> $sold the first tag that sells each download or locked part */
        $sold = [];
        while (preg_match(self::SCAN, $markdown, $match, PREG_OFFSET_CAPTURE | PREG_UNMATCHED_AS_NULL, $at) === 1) {
            [$text, $start] = $match[0];
            $end = $start + strlen((string) $text);
            $result .= substr($markdown, $at, $start - $at);
            $at = $end;
            if ($match['code'][0] !== null) {
                $result .= $text;
                continue;
            }
            $attributes = self::attributes((string) $match['attributes'][0]);
            $paywall = $match['paywall'][0] !== null;
            $inner = '';
            if ($paywall) {
                $closed = preg_match(self::PAYWALL_END, $markdown, $close, PREG_OFFSET_CAPTURE, $end) === 1;
                $inner = $closed ? substr($markdown, $end, $close[0][1] - $end) : substr($markdown, $end);
                $at = $closed ? $close[0][1] + strlen($close[0][0]) : strlen($markdown);
            } elseif ($match['closed'][0] !== '/' && preg_match('~\G([^\[\n]*)\[\s*/\s*openreceive\s*\]~i', $markdown, $label, 0, $end) === 1) {
                $inner = $label[1];
                $at = $end + strlen($label[0]);
            }
            $alone = preg_match('~(?:\A|\n)[ \t]*\z~', substr($markdown, max(0, $start - 80), min(80, $start))) === 1
                && preg_match('~\G[ \t\r]*(?:\n|\z)~', $markdown, $rest, 0, $at) === 1;
            $offer = self::offer($paywall, $attributes, $inner, $route, $currency);
            if ($offer->kind !== Offer::BUTTON && $offer->sellable()) {
                // One payment opens every tag with a key, and an order is priced from the first of
                // them. A later one that names another price would show a price nobody is charged.
                $first = $sold[$offer->key] ??= $offer;
                if ($first->priceKey() !== $offer->priceKey()) {
                    $offer = $offer->withProblem("an earlier tag on this page sells the same thing for {$first->priceText()}; give this tag the same price, or an id=\"…\" of its own");
                }
            }
            $result .= $put($offer, $alone);
        }
        if (preg_last_error() !== PREG_NO_ERROR) {
            // A page PCRE gives up on (a backtrack limit) must not print a locked part.
            throw new \RuntimeException('The page is too complex to read its OpenReceive tags: ' . preg_last_error_msg() . '.');
        }
        return $result . substr($markdown, $at);
    }

    /** @return array<string, string> */
    private static function attributes(string $text): array
    {
        // Editors turn straight quotes into curly ones; both mean the same here.
        $text = strtr($text, ['“' => '"', '”' => '"', '„' => '"', '‘' => "'", '’' => "'"]);
        preg_match_all('~([a-z]+)\s*=\s*(?:"([^"]*)"|\'([^\']*)\'|([^\s"\']+))~i', $text, $found, PREG_SET_ORDER);
        $attributes = [];
        foreach ($found as $one) {
            $attributes[strtolower($one[1])] = trim(html_entity_decode(($one[2] ?? '') . ($one[3] ?? '') . ($one[4] ?? ''), ENT_QUOTES | ENT_HTML5, 'UTF-8'));
        }
        return $attributes;
    }

    /** @param array<string, string> $attributes */
    private static function offer(bool $paywall, array $attributes, string $inner, string $route, string $currency): Offer
    {
        $file = $attributes['file'] ?? '';
        $kind = $paywall ? Offer::PAYWALL : ($file === '' ? Offer::BUTTON : Offer::FILE);
        $name = $attributes['name'] ?? ($paywall ? '' : trim(strip_tags($inner)));
        $price = $attributes['price'] ?? '';
        $currency = strtoupper($attributes['currency'] ?? $currency);
        $currency = in_array($currency, ['SAT', 'SATS'], true) ? Offer::SATS : $currency;
        $id = $attributes['id'] ?? '';
        // A payment opens what it bought for good, so the key of a download or a
        // locked part leaves the price out: changing the price closes nothing.
        // Tags that share an id, on one page or on several, open with one payment.
        $where = $id === '' ? $route : "id:{$id}";
        $key = match ($kind) {
            Offer::BUTTON => [$kind, $where, $name, $price, $currency],
            Offer::FILE => [$kind, $where, $file],
            Offer::PAYWALL => [$kind, $where, $id === '' ? $name : ''],
        };
        return new Offer(
            $kind,
            substr(hash('sha256', (string) json_encode($key)), 0, 20),
            $name,
            $price,
            $currency,
            $attributes['button'] ?? '',
            $attributes['thanks'] ?? '',
            $file,
            $paywall ? trim($inner, "\r\n") : '',
            self::problem($price, $currency, $file, $paywall ? $inner : ''),
        );
    }

    private static function problem(string $price, string $currency, string $file, string $locked): string
    {
        $pattern = $currency === Offer::SATS ? '~\A[1-9][0-9]{0,11}\z~' : '~\A[0-9]{1,9}(\.[0-9]{1,2})?\z~';
        return match (true) {
            preg_match($pattern, $price) !== 1 || trim($price, '0.') === '' => $currency === Offer::SATS
                ? 'its price must be a whole number of sats, such as price="2100"'
                : 'its price must be an amount such as price="5.00"',
            $currency !== Offer::SATS && !Rates::isQuotedFiatCurrency($currency) => "the price feeds do not quote {$currency}; see https://openreceive.org/guides/currencies",
            $file !== '' && (str_contains($file, '/') || str_contains($file, '\\') || str_starts_with($file, '.')) => 'its file must be a file name, with no folder',
            stripos($locked, '[openreceive') !== false => 'a paywall cannot hold another OpenReceive tag',
            default => '',
        };
    }
}
