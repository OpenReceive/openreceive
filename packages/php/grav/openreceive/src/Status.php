<?php

declare(strict_types=1);

namespace OpenReceiveGrav;

/** The overview on the plugin's settings page. It asks nothing of the wallet, so the page opens at once. */
final class Status
{
    public static function html(): string
    {
        $e = static fn (string $value): string => htmlspecialchars($value, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
        $missing = Requirements::missing();
        if ($missing !== []) {
            return '<p>This server\'s PHP is missing ' . $e(implode(', ', $missing)) . '. Payments work once it has them.</p>';
        }
        try {
            $html = Runtime::ready()
                ? '<p>A wallet is connected. Check everything with <code>bin/plugin openreceive doctor</code>.</p>'
                : '<p>No wallet yet. Paste a receive-only wallet code below and save.</p>';
            $orders = is_file(Runtime::databasePath()) ? Runtime::orders()->latest(10, Orders::PAID) : [];
            if ($orders === []) {
                return $html . '<p>No payments yet.</p>';
            }
            $cell = static fn (string $tag, string $text): string => "<{$tag} style=\"padding: 0.25rem 1.5rem 0.25rem 0; text-align: left\">{$text}</{$tag}>";
            $row = static fn (string $tag, array $cells): string => '<tr>' . implode('', array_map(static fn (string $text): string => $cell($tag, $e($text)), $cells)) . '</tr>';
            $html .= '<table><thead>' . $row('th', ['Paid (UTC)', 'For', 'Price', 'Page', 'Order']) . '</thead><tbody>';
            foreach ($orders as $order) {
                $html .= $row('td', [gmdate('Y-m-d H:i', (int) $order['paid_at']), $order['name'], Offer::price($order['price'], $order['currency']), $order['page'], $order['reference']]);
            }
            return $html . '</tbody></table>';
        } catch (\Throwable $error) {
            return '<p>The orders cannot be read: ' . $e(Runtime::errorMessage($error)) . '</p>';
        }
    }
}
