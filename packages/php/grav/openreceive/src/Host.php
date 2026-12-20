<?php

declare(strict_types=1);

namespace OpenReceiveGrav;

use Grav\Common\Grav;
use OpenReceive\Host as OpenReceiveHost;
use OpenReceive\Hosts\AfterPaid;
use OpenReceive\PaymentSettlement;
use OpenReceive\Server\AuthorizeContext;
use RocketTheme\Toolbox\Event\Event;

/** The bridge between the engine and the plugin's orders. The reference is the order's own. */
final class Host implements OpenReceiveHost, AfterPaid
{
    /** The visitor who made the order. The command line is the site's owner. */
    public function authorize(AuthorizeContext $context): bool
    {
        return PHP_SAPI === 'cli' || Runtime::orders()->belongsTo($context->reference(), Visitor::browser(), Visitor::username());
    }

    /** The price the page had when the visitor clicked: a price sent by a browser is never read. */
    public function amountFor(string $reference): ?array
    {
        $order = Runtime::orders()->find($reference);
        if ($order === null || $order['status'] !== Orders::AWAITING) {
            return null;
        }
        $amount = $order['currency'] === Offer::SATS ? ['sats' => (int) $order['price']] : ['currency' => $order['currency'], 'value' => $order['price']];
        return $amount + ['description' => $order['name'] ?: $order['reference']];
    }

    /** Marks the order paid in the settlement's own transaction, so the two commit together. */
    public function onPaid(PaymentSettlement $settlement): void
    {
        $connection = $settlement->connection ?? Runtime::connection();
        (new Orders($connection))->markPaid($settlement->reference, $settlement->paymentHash, $settlement->paidAt);
    }

    /** Once that has committed: other plugins hear of it, and the owner gets an email if they asked for one. */
    public function afterPaid(PaymentSettlement $settlement): void
    {
        $order = Runtime::orders()->find($settlement->reference);
        if ($order === null) {
            return;
        }
        $grav = Grav::instance();
        // A plugin has no use for the link that opens the order, and may log what it gets.
        $grav->fireEvent('onOpenReceivePaid', new Event(['order' => array_diff_key($order, ['token' => true])]));

        $to = trim((string) $grav['config']->get('plugins.openreceive.notify'));
        if ($to === '' || !isset($grav['Email'])) {
            return;
        }
        $price = Offer::price($order['price'], $order['currency']);
        $email = $grav['Email'];
        $message = $email->message(
            "Paid: {$order['name']} ({$price})",
            "{$order['reference']} was paid.\n\nFor: {$order['name']}\nPrice: {$price}\nPage: {$order['page']}\nPayment hash: {$order['payment_hash']}\n",
            'text/plain',
        )->from((string) $grav['config']->get('plugins.email.from'))->to($to);
        $email->send($message);
    }
}
