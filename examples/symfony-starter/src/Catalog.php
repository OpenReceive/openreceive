<?php

namespace App;

/**
 * The shop's one product. Prices are decimal strings: OpenReceive converts the
 * order's own amount into the Lightning invoice and never reads a price from
 * the browser.
 */
final class Catalog
{
    public const PRODUCT_NAME = 'Demo sticker';
    public const PRICE = '5.00';
    public const CURRENCY = 'USD';
}
