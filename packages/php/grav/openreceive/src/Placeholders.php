<?php

declare(strict_types=1);

namespace OpenReceiveGrav;

use Grav\Common\Grav;
use Grav\Common\Page\Interfaces\PageInterface;

/**
 * What a page shows in a tag's place. Grav caches a page's HTML, serves it as
 * Markdown and puts it in feeds and search, the same for every visitor, so
 * this holds nothing about a visitor and nothing that is sold: no locked text,
 * no file name, no words for after the payment.
 */
final class Placeholders
{
    /** The page's Markdown with every tag replaced. */
    public static function render(string $markdown, PageInterface $page): string
    {
        $route = Runtime::route($page);
        return Offers::replace($markdown, $route, Runtime::currency(), static function (Offer $offer, bool $alone) use ($route): string {
            if (!$offer->sellable()) {
                Grav::instance()['log']->warning("OpenReceive: a tag on {$route} cannot be sold: {$offer->problem}.");
            }
            return self::html($offer, $route, $alone || $offer->kind === Offer::PAYWALL);
        });
    }

    private static function html(Offer $offer, string $route, bool $block): string
    {
        $grav = Grav::instance();
        $tag = $block ? 'div' : 'span';
        $e = static fn (string $value): string => htmlspecialchars($value, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
        $note = $offer->kind === Offer::PAYWALL ? self::text('LOCKED') : '';
        if (!$offer->sellable()) {
            $html = "<{$tag} class=\"openreceive-offer\"><span class=\"openreceive-note\">" . $e(self::text($offer->kind === Offer::PAYWALL ? 'LOCKED_UNAVAILABLE' : 'UNAVAILABLE')) . "</span></{$tag}>";
            return $block ? "\n\n{$html}\n\n" : $html;
        }
        $label = $offer->button ?: match ($offer->kind) {
            Offer::PAYWALL => self::text('UNLOCK', $offer->priceText()),
            default => ($offer->name === '' ? self::text('PAY') : $offer->name) . ' · ' . $offer->priceText(),
        };
        $prefix = rtrim($grav['uri']->rootUrl(false), '/') . $grav['language']->getLanguageURLPrefix() . Runtime::PREFIX;
        $html = "<{$tag} class=\"openreceive-offer openreceive-{$offer->kind}\" data-openreceive-offer=\"{$offer->key}\" data-openreceive-page=\"{$e($route)}\" data-openreceive-prefix=\"{$e($prefix)}\">"
            . ($note === '' ? '' : "<span class=\"openreceive-note\">{$e($note)}</span>")
            . "<button type=\"button\" class=\"openreceive-pay button\">{$e($label)}</button></{$tag}>";
        // Blank lines make it a Markdown block of its own; inside a sentence it stays on the line.
        return $block ? "\n\n{$html}\n\n" : $html;
    }

    /** One of the plugin's phrases, in the page's language. */
    public static function text(string $key, string ...$values): string
    {
        return (string) Grav::instance()['language']->translate(['PLUGIN_OPENRECEIVE.' . $key, ...$values]);
    }
}
