<?php

declare(strict_types=1);

namespace PrestaShop\Module\OpenReceive;

use OpenReceive\Host as OpenReceiveHost;
use OpenReceive\Hosts\AfterPaid;
use OpenReceive\PaymentSettlement;
use OpenReceive\Server\AuthorizeContext;

/**
 * The bridge between the engine and PrestaShop's orders. The reference is
 * the order's id; PrestaShop owns the order, its customer and its total.
 *
 * A settled payment is recorded the way PrestaShop's own payment modules
 * record one: an order payment whose transaction id is the payment hash,
 * inside the settlement transaction. Once that has committed, the order
 * moves to PrestaShop's "Payment accepted", which makes its invoice, sends
 * the customer's email and runs the other modules' hooks (Completion).
 *
 * PrestaShop can split one cart into several orders that share a reference.
 * The first of them carries the payment, for their total.
 */
final class Host implements OpenReceiveHost, AfterPaid
{
    /** An order this module created, by its id. */
    public static function order(string $reference): ?\Order
    {
        if (!preg_match('/\A[1-9][0-9]{0,9}\z/', $reference)) {
            return null;
        }
        $order = new \Order((int) $reference);
        return \Validate::isLoadedObject($order) && $order->module === Runtime::MODULE ? $order : null;
    }

    /**
     * The orders PrestaShop made from the same cart, the first one first.
     *
     * @return list<array{id_order: string, current_state: string, total_paid_tax_incl: string, total_paid_real: string}>
     */
    public static function group(\Order $order): array
    {
        $rows = Runtime::connection()->query(
            'SELECT id_order, current_state, total_paid_tax_incl, total_paid_real FROM `' . _DB_PREFIX_ . 'orders` WHERE reference = ? AND id_cart = ? ORDER BY id_order',
            [(string) $order->reference, (int) $order->id_cart],
        );
        if ($rows === []) {
            $rows = [['id_order' => $order->id, 'current_state' => $order->current_state, 'total_paid_tax_incl' => $order->total_paid_tax_incl, 'total_paid_real' => $order->total_paid_real]];
        }
        /** @var list<array{id_order: string, current_state: string, total_paid_tax_incl: string, total_paid_real: string}> $rows */
        return array_map(static fn (array $row): array => array_map(strval(...), $row), $rows);
    }

    /** The order whose checkout pays for the whole cart. */
    public static function primaryId(\Order $order): int
    {
        return (int) self::group($order)[0]['id_order'];
    }

    /**
     * The customer the order belongs to, signed in (or still in their guest
     * checkout), or a browser PrestaShop already showed the order's page to
     * (see Runtime::checkoutHtml). The console is the shop owner.
     */
    public function authorize(AuthorizeContext $context): bool
    {
        $order = self::order($context->reference());
        if ($order === null) {
            return false;
        }
        if (PHP_SAPI === 'cli') {
            return true;
        }
        $shop = \Context::getContext();
        $customer = $shop->customer;
        if ($customer instanceof \Customer && $customer->isLogged(true) && (int) $customer->id === (int) $order->id_customer) {
            return true;
        }
        return isset($shop->cookie) && Grants::allows((string) $shop->cookie->{Runtime::COOKIE_GRANTS}, (int) $order->id);
    }

    /**
     * What an order still awaiting its payment owes, with tax and shipping,
     * in its own currency: less any payment the merchant already recorded
     * on it by hand.
     */
    public function amountFor(string $reference): ?array
    {
        $order = self::order($reference);
        if ($order === null || !in_array((int) $order->current_state, Runtime::payableStates(), true)) {
            return null;
        }
        $group = self::group($order);
        if ((int) $group[0]['id_order'] !== (int) $order->id) {
            return null;
        }
        $price = self::price($order, $group);
        if (!Amounts::isPositive($price['value'])) {
            return null;
        }
        return $price + ['description' => 'Order ' . $order->reference];
    }

    /**
     * What a cart's orders owe now, and in which currency. $ownPayments are
     * amounts already on the orders that must not count as paid: Completion
     * passes the payment being settled, to ask what the orders owed before it.
     *
     * @param list<array{total_paid_tax_incl: string, total_paid_real: string}> $group
     * @param list<string> $ownPayments
     * @return array{currency: string, value: string}
     */
    public static function price(\Order $order, array $group, array $ownPayments = []): array
    {
        $currency = new \Currency((int) $order->id_currency);
        return [
            'currency' => strtoupper((string) $currency->iso_code),
            'value' => Amounts::due(
                [...array_column($group, 'total_paid_tax_incl'), ...$ownPayments],
                array_column($group, 'total_paid_real'),
                (int) ($currency->precision ?? 2),
            ),
        ];
    }

    /**
     * Records the payment inside the settlement transaction, so the two
     * commit together: an order payment whose transaction id is the payment
     * hash, for the amount the customer was charged, in the currency they
     * were charged in. Whether that is what the order owes is Completion's
     * question, asked under its lock.
     */
    public function onPaid(PaymentSettlement $settlement): void
    {
        $order = self::order($settlement->reference);
        if ($order === null) {
            throw new \RuntimeException("Order {$settlement->reference} is missing; its payment {$settlement->paymentHash} is settled in the wallet.");
        }
        $recorded = Runtime::connection()->query(
            'SELECT id_order_payment FROM `' . _DB_PREFIX_ . 'order_payment` WHERE order_reference = ? AND transaction_id = ?',
            [(string) $order->reference, $settlement->paymentHash],
        );
        if ($recorded !== []) {
            return;
        }
        $charged = self::charged($settlement, $order);
        if ($charged === null) {
            // PrestaShop has no currency to say this payment in. Completion reports it.
            return;
        }
        // PrestaShop's payment API takes a float; the value is the exact decimal string, rounded to cents.
        if (!$order->addOrderPayment((float) $charged['value'], null, $settlement->paymentHash, $charged['currency'])) {
            throw new \RuntimeException("PrestaShop did not record the payment {$settlement->paymentHash} on order {$order->reference}.");
        }
    }

    /** Moves the order to "Payment accepted" once the payment has committed. */
    public function afterPaid(PaymentSettlement $settlement): void
    {
        Completion::complete((int) $settlement->reference);
    }

    /**
     * The amount the customer was charged, as an order payment takes it:
     * what the order owed when the Lightning invoice was made, and the
     * currency that was in when it is no longer the order's (null for the
     * order's own). An invoice without a quote was made for an order priced
     * in bitcoin: its amount is the order's, while the order still owes
     * those sats. Null when the shop has no currency to say the payment in.
     *
     * @return array{value: string, currency: ?\Currency}|null
     */
    private static function charged(PaymentSettlement $settlement, \Order $order): ?array
    {
        $rows = $settlement->connection?->query('SELECT checkout_data FROM ' . Runtime::table() . ' WHERE payment_hash = ?', [$settlement->paymentHash]) ?? [];
        $paid = PaidPrice::ofCheckout((string) ($rows[0]['checkout_data'] ?? ''));
        $fiat = PaidPrice::fiat($paid);
        $price = self::price($order, self::group($order));
        if ($fiat === null) {
            return PaidPrice::is($paid, $price) ? ['value' => $price['value'], 'currency' => null] : null;
        }
        if ($fiat['currency'] === $price['currency']) {
            return ['value' => $fiat['value'], 'currency' => null];
        }
        $currency = new \Currency((int) \Currency::getIdByIsoCode($fiat['currency'], 0, false, true));
        return \Validate::isLoadedObject($currency) ? ['value' => $fiat['value'], 'currency' => $currency] : null;
    }
}
