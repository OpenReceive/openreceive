<?php

declare(strict_types=1);

namespace OpenReceiveGrav;

/** An order of the owner's own and its invoice, through the same route a browser uses. */
final class TestInvoice
{
    /** @return array{bool, string} whether it worked, and what to print */
    public static function make(string $amount): array
    {
        $offer = Offers::parse('[openreceive name="Test invoice" price="' . str_replace('"', '', $amount) . '" /]', '', Runtime::currency())[0] ?? null;
        if ($offer === null || !$offer->sellable()) {
            return [false, 'The amount cannot be charged: ' . ($offer->problem ?? 'it is not readable') . '.'];
        }
        if (!Runtime::ready()) {
            return [false, 'Save the wallet code first: bin/plugin openreceive configure --nwc-uri=- < /path/to/code-file'];
        }
        $order = Runtime::orders()->open($offer, '', '', '', null, time());
        $answer = Endpoint::handle('POST', '/checkouts', ['Content-Type' => 'application/json'], [], (string) json_encode(['reference' => $order['reference']]), ['REMOTE_ADDR' => '127.0.0.1']);
        $body = json_decode((string) $answer->getBody(), true) ?: [];
        if ($answer->getStatusCode() !== 201) {
            return [false, sprintf('%s (HTTP %d, request_id %s)', $body['message'] ?? 'The invoice was not made.', $answer->getStatusCode(), $body['request_id'] ?? 'none')];
        }
        $checkout = $body['checkout'];
        $lines = [
            'Invoice: ' . $checkout['bolt11'],
            'Payment hash: ' . $checkout['payment_hash'],
            sprintf('Order %s: %s sats for %s, expires %s UTC.', $order['reference'], number_format(intdiv((int) $checkout['amount_msats'], 1000)), $offer->priceText(), gmdate('Y-m-d H:i', (int) $checkout['expires_at'])),
            'Once it is paid, bin/plugin openreceive reconcile marks the order paid and bin/plugin openreceive orders shows it.',
            'A visitor can pay with:',
            '  Bitcoin Lightning: available',
        ];
        foreach (array_filter($body['payment_methods'] ?? [], 'is_array') as $method) {
            $lines[] = sprintf('  %s on %s: %s', $method['label'] ?? '?', $method['network_label'] ?? '?', ($method['available'] ?? false) ? 'available' : 'unavailable — ' . ($method['unavailable_message'] ?? $method['unavailable_reason'] ?? 'no reason given'));
        }
        return [true, implode("\n", $lines)];
    }
}
