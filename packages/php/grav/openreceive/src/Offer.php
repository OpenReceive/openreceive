<?php

declare(strict_types=1);

namespace OpenReceiveGrav;

/**
 * One thing a page sells, as its author wrote it: a pay button, a download, or
 * a part of the page that opens once it is paid for. Read from the page every
 * time it matters, so the price charged is the price the page has now.
 */
final class Offer
{
    public const BUTTON = 'button';
    public const FILE = 'file';
    public const PAYWALL = 'paywall';

    /** ISO codes, plus SATS for a price in satoshis. */
    public const SATS = 'SATS';

    public function __construct(
        public readonly string $kind,
        /** What a payment buys, the same for every visitor. A paid order for it opens it. */
        public readonly string $key,
        public readonly string $name,
        /** An exact decimal string, as written: "5.00". */
        public readonly string $price,
        public readonly string $currency,
        /** The words on the button; '' for the default. */
        public readonly string $button = '',
        /** What the payer reads once a button is paid; '' for the default. */
        public readonly string $thanks = '',
        /** The paid file's name in the plugin's files folder. */
        public readonly string $file = '',
        /** The Markdown a payment opens. Never rendered into a page. */
        public readonly string $locked = '',
        /** Why this cannot be sold as written, for the site's owner; '' when it can. */
        public readonly string $problem = '',
    ) {
    }

    public function sellable(): bool
    {
        return $this->problem === '';
    }

    public function priceText(): string
    {
        return self::price($this->price, $this->currency);
    }

    /** A price as a page shows it: "5.00 USD", "2,100 sats". */
    public static function price(string $price, string $currency): string
    {
        return $currency === self::SATS ? number_format((int) $price) . ' sats' : "{$price} {$currency}";
    }
}
