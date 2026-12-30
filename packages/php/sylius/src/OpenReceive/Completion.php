<?php

declare(strict_types=1);

namespace OpenReceive\SyliusPlugin\OpenReceive;

use Doctrine\DBAL\LockMode;
use Doctrine\ORM\EntityManagerInterface;
use Doctrine\Persistence\ManagerRegistry;
use OpenReceive\ConfigurationError;
use OpenReceive\PaymentSettlement;
use OpenReceive\Storage\PaymentsSchema;
use OpenReceive\Symfony\EngineFactory;
use OpenReceive\Symfony\SettlementRepair;
use OpenReceive\SyliusPlugin\OpenReceiveSyliusPlugin;
use Psr\Log\LoggerInterface;
use Psr\Log\NullLogger;
use Sylius\Abstraction\StateMachine\StateMachineInterface;
use Sylius\Component\Core\Model\OrderInterface;
use Sylius\Component\Core\Model\PaymentInterface;
use Sylius\Component\Core\Model\PaymentMethodInterface;
use Sylius\Component\Core\OrderCheckoutStates;
use Sylius\Component\Core\OrderPaymentStates;
use Sylius\Component\Order\Model\OrderInterface as BaseOrderInterface;
use Sylius\Component\Payment\Model\GatewayConfigInterface;
use Sylius\Component\Payment\Model\PaymentRequestInterface;
use Sylius\Component\Payment\PaymentRequestTransitions;
use Sylius\Component\Payment\PaymentTransitions;
use Sylius\Component\Payment\Repository\PaymentRequestRepositoryInterface;

/**
 * How a settled Lightning payment reaches the Sylius order.
 *
 * The reference is the order's id. When its invoice settles, the engine's
 * settlement transaction (on the DBAL connection Sylius's entity manager
 * uses) calls onPaid, and this applies Sylius's own `sylius_payment`
 * `complete` transition to the order's payment, through Sylius's state
 * machine: its listeners move the order's payment state to `paid`. The
 * payment's open payment requests complete too, and the entity manager
 * flushes into the same transaction, so the payment row and the order
 * commit together or roll back together for the next pass.
 *
 * A payment that settled while its order could not move (a guard on the
 * transition, a failure after the row committed) stays a settled row beside
 * an unpaid order. repair() finds those and completes them; it runs after
 * every `openreceive:reconcile` pass, when the payer looks at the order
 * again, and when Sylius asks a payment request for its status.
 *
 * An order someone cancelled, or whose payment someone moved on, is the
 * merchant's decision: it is never moved again. The payment is in the
 * wallet and in openreceive_payments, and the log says so.
 *
 * An invoice stays payable in the wallet whatever happens to the order
 * behind it. So under the same lock as the write, what the paid invoice was
 * made for is compared, amount and currency, with what the order's payment
 * comes to then. When they differ the payment is not completed: the order
 * stays unpaid, its payment's details name the payment hash and the paid
 * price, and the log tells the merchant, once.
 */
final class Completion implements SettlementRepair
{
    /** At most this many orders per repair pass. */
    public const REPAIR_BATCH = 50;

    /** The payment states an unpaid order's payment waits in. */
    public const OPEN_STATES = [PaymentInterface::STATE_NEW, PaymentInterface::STATE_PROCESSING];

    /**
     * @param class-string<OrderInterface> $orderClass
     * @param PaymentRequestRepositoryInterface<PaymentRequestInterface> $paymentRequests
     */
    public function __construct(
        private readonly ManagerRegistry $registry,
        private readonly string $orderClass,
        private readonly StateMachineInterface $stateMachine,
        private readonly PaymentRequestRepositoryInterface $paymentRequests,
        private readonly EngineFactory $engine,
        private readonly LoggerInterface $logger = new NullLogger(),
    ) {
    }

    /** Whether a payment method is this plugin's. */
    public static function isOpenReceive(?PaymentMethodInterface $method): bool
    {
        $config = $method?->getGatewayConfig();
        if (!$config instanceof GatewayConfigInterface) {
            return false;
        }
        return ($config->getConfig()['factory'] ?? $config->getFactoryName()) === OpenReceiveSyliusPlugin::GATEWAY;
    }

    /** A placed order (checkout completed, not a cart) by its id, the reference. */
    public function order(string $reference): ?OrderInterface
    {
        if (preg_match('/\A[1-9][0-9]{0,18}\z/', $reference) !== 1) {
            return null;
        }
        $order = $this->manager()->find($this->orderClass, (int) $reference);
        if (!$order instanceof OrderInterface || $order->getCheckoutState() !== OrderCheckoutStates::STATE_COMPLETED) {
            return null;
        }
        return $order;
    }

    /** The order's payment that a Lightning checkout pays: its last open payment, by this plugin's method. */
    public static function payable(OrderInterface $order): ?PaymentInterface
    {
        if ($order->getState() !== BaseOrderInterface::STATE_NEW || $order->getPaymentState() === OrderPaymentStates::STATE_PAID) {
            return null;
        }
        $payment = self::openPayment($order);
        return $payment !== null && self::isOpenReceive($payment->getMethod()) ? $payment : null;
    }

    /** The order's last payment still waiting to be paid, whatever its method. */
    public static function openPayment(OrderInterface $order): ?PaymentInterface
    {
        $open = null;
        foreach ($order->getPayments() as $payment) {
            if ($payment instanceof PaymentInterface && in_array($payment->getState(), self::OPEN_STATES, true)) {
                $open = $payment;
            }
        }
        return $open;
    }

    /**
     * The engine's onPaid: runs inside the settlement transaction. A throw
     * rolls back the payment row with the order, and the next pass retries.
     */
    public function onPaid(PaymentSettlement $settlement): void
    {
        $manager = $this->manager();
        if ($manager->getConnection() !== $this->engine->connection()->dbal()) {
            throw new ConfigurationError('openreceive.connection must be the connection Sylius\'s entity manager uses, so the order and its payment row commit together.');
        }
        try {
            $this->completeLocked($manager, $settlement->reference, $settlement->paymentHash);
        } catch (\Throwable $error) {
            // The transaction rolls back; the entities in memory must not
            // reach a later flush in the same process.
            $this->forget($manager);
            throw $error;
        }
    }

    /**
     * Completes one order whose payment is settled in openreceive_payments,
     * in its own transaction. Whether the order is paid afterwards.
     */
    public function completeIfSettled(OrderInterface $order): bool
    {
        if ($order->getPaymentState() === OrderPaymentStates::STATE_PAID) {
            return true;
        }
        $reference = (string) $order->getId();
        $hash = $this->settledHash($reference);
        if ($hash === null) {
            return false;
        }
        $manager = $this->manager();
        try {
            return (bool) $manager->wrapInTransaction(fn (): bool => $this->completeLocked($manager, $reference, $hash));
        } catch (\Throwable $error) {
            $this->logger->error('OpenReceive could not complete order ' . $reference . ', paid by ' . $hash . ': ' . $error->getMessage());
            if (!$manager->isOpen()) {
                $this->registry->resetManager();
            }
            return false;
        }
    }

    /** Completes the orders whose payment settled but that still wait for it. */
    public function repair(): void
    {
        foreach ($this->pending() as $reference) {
            $order = $this->order($reference);
            if ($order !== null) {
                $this->completeIfSettled($order);
            }
        }
    }

    /**
     * The references (order ids) with a settled row while the order is
     * placed, not paid, and has a payment still open.
     *
     * @return list<string>
     */
    public function pending(): array
    {
        $manager = $this->manager();
        $orders = $manager->getClassMetadata($this->orderClass);
        $payments = $manager->getClassMetadata((string) $orders->getAssociationTargetClass('payments'));
        $id = 'o.' . $orders->getColumnName('id');
        $connection = $this->engine->connection();
        // The id is an integer and the reference a string: MySQL and SQLite
        // compare them as numbers, so the two tables' collations never meet.
        $match = $connection->dialect() === 'pgsql' ? "CAST({$id} AS TEXT) = p.reference" : "{$id} = p.reference";
        $rows = $connection->query(
            'SELECT DISTINCT p.reference FROM ' . PaymentsSchema::DEFAULT_TABLE . ' p'
            . ' INNER JOIN ' . $orders->getTableName() . ' o ON ' . $match
            . ' INNER JOIN ' . $payments->getTableName() . ' sp ON sp.' . $payments->getSingleAssociationJoinColumnName('order') . ' = ' . $id
            . ' WHERE p.status = ?'
            . ' AND o.' . $orders->getColumnName('state') . ' = ?'
            . ' AND o.' . $orders->getColumnName('checkoutState') . ' = ?'
            . ' AND o.' . $orders->getColumnName('paymentState') . ' <> ?'
            . ' AND sp.' . $payments->getColumnName('state') . ' IN (?, ?)'
            . ' ORDER BY p.reference LIMIT ' . self::REPAIR_BATCH,
            ['settled', BaseOrderInterface::STATE_NEW, OrderCheckoutStates::STATE_COMPLETED, OrderPaymentStates::STATE_PAID, ...self::OPEN_STATES],
        );
        return array_map(static fn (array $row): string => (string) $row['reference'], $rows);
    }

    /** The hash of the reference's first settled attempt, or null. */
    public function settledHash(string $reference): ?string
    {
        $rows = $this->engine->connection()->query(
            'SELECT payment_hash FROM ' . PaymentsSchema::DEFAULT_TABLE . ' WHERE reference = ? AND status = ? ORDER BY id LIMIT 1',
            [$reference, 'settled'],
        );
        return isset($rows[0]['payment_hash']) ? (string) $rows[0]['payment_hash'] : null;
    }

    /** Inside a transaction: lock the order, complete its open payment. Whether the order is paid. */
    private function completeLocked(EntityManagerInterface $manager, string $reference, string $paymentHash): bool
    {
        $order = $manager->find($this->orderClass, (int) $reference);
        if (!$order instanceof OrderInterface) {
            $this->logger->warning("OpenReceive: payment {$paymentHash} settled for order id {$reference}, which does not exist. The payment is in the wallet.");
            return false;
        }
        // Another process may have moved it since this one loaded it.
        $manager->refresh($order, LockMode::PESSIMISTIC_WRITE);
        if ($order->getPaymentState() === OrderPaymentStates::STATE_PAID) {
            return true;
        }
        $payment = self::openPayment($order);
        if ($order->getState() !== BaseOrderInterface::STATE_NEW || $payment === null) {
            $this->logger->warning(sprintf(
                'OpenReceive: order %s (id %s) was paid by Lightning payment %s, but it is %s with no payment waiting. OpenReceive left it as it is; the payment is in the wallet.',
                (string) $order->getNumber(),
                $reference,
                $paymentHash,
                (string) $order->getState(),
            ));
            return false;
        }
        $manager->refresh($payment);
        $paid = $this->paidPrice($paymentHash);
        $price = ['currency' => strtoupper((string) $payment->getCurrencyCode()), 'value' => Amounts::decimal(max(0, (int) $payment->getAmount()))];
        if (!PaidPrice::is($paid, $price)) {
            $this->noteOtherTotal($manager, $order, $payment, $reference, $paymentHash, PaidPrice::label($paid), $price['value'] . ' ' . $price['currency']);
            return false;
        }
        if (!$this->stateMachine->can($payment, PaymentTransitions::GRAPH, PaymentTransitions::TRANSITION_COMPLETE)) {
            $this->logger->warning("OpenReceive: payment {$paymentHash} settled for order {$order->getNumber()}, but Sylius does not let its payment complete now. The next reconcile pass tries again.");
            return false;
        }
        if (!self::isOpenReceive($payment->getMethod())) {
            $this->logger->notice("OpenReceive: order {$order->getNumber()} was paid by Lightning payment {$paymentHash} after its payment method changed to another; the payment is completed all the same.");
        }
        $payment->setDetails(array_merge($payment->getDetails(), [
            'openreceive' => ['payment_hash' => $paymentHash, 'reference' => $reference],
        ]));
        $this->stateMachine->apply($payment, PaymentTransitions::GRAPH, PaymentTransitions::TRANSITION_COMPLETE);
        foreach ($this->paymentRequests->findByPaymentIdAndStates($payment->getId(), [PaymentRequestInterface::STATE_NEW, PaymentRequestInterface::STATE_PROCESSING]) as $request) {
            if ($this->stateMachine->can($request, PaymentRequestTransitions::GRAPH, PaymentRequestTransitions::TRANSITION_COMPLETE)) {
                $this->stateMachine->apply($request, PaymentRequestTransitions::GRAPH, PaymentRequestTransitions::TRANSITION_COMPLETE);
            }
        }
        $manager->flush();
        return $order->getPaymentState() === OrderPaymentStates::STATE_PAID;
    }

    /** What the invoice behind a payment hash was made for (PaidPrice), read in the open transaction. */
    private function paidPrice(string $paymentHash): string
    {
        $rows = $this->engine->connection()->query('SELECT checkout_data FROM ' . PaymentsSchema::DEFAULT_TABLE . ' WHERE payment_hash = ?', [$paymentHash]);
        return PaidPrice::ofCheckout((string) ($rows[0]['checkout_data'] ?? ''));
    }

    /**
     * The paid invoice was made for another price than the order's payment
     * has now. The payment stays open and the order unpaid; the payment's
     * details keep the hash and the paid price, and the log says it once.
     */
    private function noteOtherTotal(EntityManagerInterface $manager, OrderInterface $order, PaymentInterface $payment, string $reference, string $paymentHash, string $paid, string $now): void
    {
        $details = $payment->getDetails();
        if (($details['openreceive']['other_total'] ?? null) === $paymentHash) {
            return;
        }
        $payment->setDetails(array_merge($details, [
            'openreceive' => ['payment_hash' => $paymentHash, 'reference' => $reference, 'paid_price' => $paid, 'other_total' => $paymentHash],
        ]));
        $manager->flush();
        $this->logger->warning(sprintf(
            'OpenReceive: order %s (id %s) was paid by Lightning payment %s, but its invoice was made for %s and the order\'s payment now comes to %s.'
            . ' OpenReceive left the order unpaid: settle the difference with the customer and complete the payment, or refund it. The payment is in the wallet.',
            (string) $order->getNumber(),
            $reference,
            $paymentHash,
            $paid,
            $now,
        ));
    }

    private function manager(): EntityManagerInterface
    {
        $manager = $this->registry->getManagerForClass($this->orderClass);
        if (!$manager instanceof EntityManagerInterface) {
            throw new ConfigurationError("No Doctrine entity manager handles {$this->orderClass}.");
        }
        return $manager;
    }

    private function forget(EntityManagerInterface $manager): void
    {
        if ($manager->isOpen()) {
            $manager->clear();
            return;
        }
        $this->registry->resetManager();
    }
}
