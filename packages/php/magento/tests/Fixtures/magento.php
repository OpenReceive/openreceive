<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

/*
 * Stand-ins for the Magento classes Model\Host calls, written from Magento
 * 2.4.8's own: enough of each to run the module's settlement and its emails
 * without Magento. An order is "saved" the way Magento's order resource saves
 * one, state handler included (Magento\Sales\Model\ResourceModel\Order\
 * Handler\State::check), which is what moves a paid order with nothing to
 * ship on to Complete. tests/e2e/run.sh is the run against Magento itself.
 */

namespace Magento\Sales\Api\Data {
    interface OrderInterface
    {
    }
}

namespace Magento\Sales\Model {
    class Order implements \Magento\Sales\Api\Data\OrderInterface
    {
        public const STATE_PENDING_PAYMENT = 'pending_payment';
        public const STATE_PROCESSING = 'processing';
        public const STATE_COMPLETE = 'complete';
        public const STATE_CLOSED = 'closed';
        public const STATE_CANCELED = 'canceled';
        public const STATE_HOLDED = 'holded';
        public const STATE_PAYMENT_REVIEW = 'payment_review';

        public int $entityId = 0;

        public int $customerId = 0;

        /** Magento's random per-order secret; the pay link's token is made from it. */
        public string $protectCode = '';

        public string $incrementId = '';

        public ?string $state = null;

        public ?string $status = null;

        public string $orderCurrencyCode = 'USD';

        public string $grandTotal = '0.0000';

        public string $baseCurrencyCode = 'USD';

        public string $baseGrandTotal = '0.0000';

        public bool $isVirtual = false;

        /** Whether its items still wait for an invoice, and for a shipment. */
        public bool $toInvoice = true;

        public bool $toShip = true;

        public ?int $emailSent = null;

        public ?string $holdBeforeState = null;

        public ?Order\Payment $payment = null;

        /** @var list<Order\Invoice> */
        public array $invoices = [];

        /** @var list<string> */
        public array $comments = [];

        public function getEntityId(): int
        {
            return $this->entityId;
        }

        public function getIncrementId(): string
        {
            return $this->incrementId;
        }

        public function getState(): ?string
        {
            return $this->state;
        }

        public function setState(string $state): self
        {
            $this->state = $state;
            return $this;
        }

        public function getStatus(): ?string
        {
            return $this->status;
        }

        public function setStatus(string $status): self
        {
            $this->status = $status;
            return $this;
        }

        public function getOrderCurrencyCode(): string
        {
            return $this->orderCurrencyCode;
        }

        public function getGrandTotal(): string
        {
            return $this->grandTotal;
        }

        public function getBaseCurrencyCode(): string
        {
            return $this->baseCurrencyCode;
        }

        public function getBaseGrandTotal(): string
        {
            return $this->baseGrandTotal;
        }

        public function getIsVirtual(): bool
        {
            return $this->isVirtual;
        }

        public function getEmailSent(): ?int
        {
            return $this->emailSent;
        }

        public function getCustomerId(): int
        {
            return $this->customerId;
        }

        public function getProtectCode(): string
        {
            return $this->protectCode;
        }

        public function hasInvoices(): bool
        {
            return $this->invoices !== [];
        }

        public function getPayment(): ?Order\Payment
        {
            return $this->payment;
        }

        /** @return list<Order\Invoice> */
        public function getInvoiceCollection(): array
        {
            return $this->invoices;
        }

        public function getConfig(): object
        {
            return new class () {
                public function getStateDefaultStatus(string $state): string
                {
                    return $state;
                }
            };
        }

        public function addCommentToStatusHistory(string $comment): self
        {
            $this->comments[] = $comment;
            return $this;
        }

        public function isCanceled(): bool
        {
            return $this->state === self::STATE_CANCELED;
        }

        public function isPaymentReview(): bool
        {
            return $this->state === self::STATE_PAYMENT_REVIEW;
        }

        public function canUnhold(): bool
        {
            return $this->state === self::STATE_HOLDED;
        }

        public function canInvoice(): bool
        {
            if ($this->canUnhold() || $this->isPaymentReview()) {
                return false;
            }
            if ($this->isCanceled() || $this->state === self::STATE_COMPLETE || $this->state === self::STATE_CLOSED) {
                return false;
            }
            return $this->toInvoice;
        }

        public function canShip(): bool
        {
            if ($this->canUnhold() || $this->isPaymentReview()) {
                return false;
            }
            if ($this->isVirtual || $this->isCanceled()) {
                return false;
            }
            return $this->toShip;
        }

        public function canHold(): bool
        {
            return !in_array($this->state, [self::STATE_CANCELED, self::STATE_PAYMENT_REVIEW, self::STATE_COMPLETE, self::STATE_CLOSED, self::STATE_HOLDED], true);
        }

        public function hold(): self
        {
            if (!$this->canHold()) {
                throw new \RuntimeException('A hold action is not available.');
            }
            $this->holdBeforeState = $this->state;
            return $this->setState(self::STATE_HOLDED)->setStatus(self::STATE_HOLDED);
        }
    }

    class OrderFactory
    {
        public function create(): Order
        {
            return new Order();
        }
    }
}

namespace Magento\Sales\Model\Order {
    use Magento\Sales\Model\Order;

    class Payment
    {
        public string $method = 'openreceive';

        public ?string $lastTransId = null;

        public ?string $transactionId = null;

        /** @var array<string, mixed> */
        public array $additionalInformation = [];

        public function getMethod(): string
        {
            return $this->method;
        }

        public function setAdditionalInformation(string $key, mixed $value): self
        {
            $this->additionalInformation[$key] = $value;
            return $this;
        }

        public function setTransactionId(string $id): self
        {
            $this->transactionId = $id;
            return $this;
        }

        public function setLastTransId(string $id): self
        {
            $this->lastTransId = $id;
            return $this;
        }

        public function getLastTransId(): ?string
        {
            return $this->lastTransId;
        }
    }

    class Invoice
    {
        public const CAPTURE_OFFLINE = 'offline';

        public ?string $transactionId = null;

        public ?string $captureCase = null;

        public ?int $emailSent = null;

        public bool $registered = false;

        public function __construct(public int $orderId = 0)
        {
        }

        public function setRequestedCaptureCase(string $case): self
        {
            $this->captureCase = $case;
            return $this;
        }

        public function setTransactionId(string $id): self
        {
            $this->transactionId = $id;
            return $this;
        }

        public function getTransactionId(): ?string
        {
            return $this->transactionId;
        }

        public function getEmailSent(): ?int
        {
            return $this->emailSent;
        }

        public function register(): self
        {
            $this->registered = true;
            return $this;
        }
    }
}

namespace Magento\Sales\Model\Order\Email\Sender {
    use Magento\Sales\Model\Order;
    use Magento\Sales\Model\Order\Invoice;
    use Magento\Sales\Model\ResourceModel\Order as OrderResource;

    class OrderSender
    {
        /** @var list<int> order ids */
        public array $sent = [];

        public bool $works = true;

        public function send(Order $order): bool
        {
            if (!$this->works) {
                return false;
            }
            $this->sent[] = $order->entityId;
            $order->emailSent = 1;
            OrderResource::store($order);
            return true;
        }
    }

    class InvoiceSender
    {
        /** @var list<string> the invoices' transaction ids */
        public array $sent = [];

        public bool $works = true;

        public function send(Invoice $invoice): bool
        {
            if (!$this->works) {
                return false;
            }
            $this->sent[] = (string) $invoice->transactionId;
            $invoice->emailSent = 1;
            $order = OrderResource::stored($invoice->orderId);
            foreach ($order->invoices as $stored) {
                if ($stored->transactionId === $invoice->transactionId) {
                    $stored->emailSent = 1;
                }
            }
            OrderResource::store($order);
            return true;
        }
    }
}

namespace Magento\Sales\Model\ResourceModel {
    use Magento\Sales\Model\Order as OrderModel;

    class Order
    {
        /** @var array<int, string> The saved orders, each as it was at its last save. */
        public static array $rows = [];

        public static function store(OrderModel $order): void
        {
            self::$rows[$order->entityId] = serialize($order);
        }

        public static function stored(int $id): OrderModel
        {
            return unserialize(self::$rows[$id]);
        }

        public function load(OrderModel $order, int $id): self
        {
            if (isset(self::$rows[$id])) {
                foreach (get_object_vars(self::stored($id)) as $name => $value) {
                    $order->{$name} = $value;
                }
            }
            return $this;
        }

        /** As the resource's _beforeSave: Handler\State::check adjusts the state, then the row is written. */
        public function save(OrderModel $order): self
        {
            $state = $order->getState();
            if (!($order->isCanceled() || $order->canUnhold() || $order->canInvoice())) {
                if ($state === OrderModel::STATE_PROCESSING && !$order->canShip()) {
                    $order->setState(OrderModel::STATE_COMPLETE)->setStatus(OrderModel::STATE_COMPLETE);
                }
            }
            self::store($order);
            return $this;
        }
    }
}

namespace Magento\Sales\Model\Service {
    use Magento\Sales\Model\Order;
    use Magento\Sales\Model\Order\Invoice;

    class InvoiceService
    {
        public function prepareInvoice(Order $order): Invoice
        {
            return new Invoice($order->entityId);
        }
    }
}

namespace Magento\Framework\DB {
    use Magento\Sales\Model\Order;
    use Magento\Sales\Model\Order\Invoice;
    use Magento\Sales\Model\ResourceModel\Order as OrderResource;

    /** Saves its objects together: a registered invoice joins its order and takes its items; then the order is saved. */
    class Transaction
    {
        /** @var list<object> */
        private array $objects = [];

        public function addObject(object $object): self
        {
            $this->objects[] = $object;
            return $this;
        }

        public function save(): self
        {
            $invoices = array_values(array_filter($this->objects, static fn (object $object): bool => $object instanceof Invoice));
            foreach ($this->objects as $object) {
                if ($object instanceof Order) {
                    foreach ($invoices as $invoice) {
                        if ($invoice->registered) {
                            $object->invoices[] = $invoice;
                            $object->toInvoice = false;
                        }
                    }
                    (new OrderResource())->save($object);
                }
            }
            return $this;
        }
    }

    class TransactionFactory
    {
        public function create(): Transaction
        {
            return new Transaction();
        }
    }
}

namespace Magento\Framework\App {
    class ResourceConnection
    {
        public function getTableName(string $name): string
        {
            return $name;
        }
    }
}

namespace Magento\Checkout\Model {
    /** The browser's checkout session: it lives on the server, and holds the orders the browser may pay. */
    class Session
    {
        /** @var array<string, mixed> */
        public array $data = [];

        public int $lastOrderId = 0;

        public function getData(string $key): mixed
        {
            return $this->data[$key] ?? null;
        }

        public function setData(string $key, mixed $value): self
        {
            $this->data[$key] = $value;
            return $this;
        }

        public function getLastOrderId(): int
        {
            return $this->lastOrderId;
        }
    }
}

namespace Magento\Customer\Model {
    class Session
    {
        /** The signed-in customer's id; 0 for a guest. */
        public int $customerId = 0;

        public function isLoggedIn(): bool
        {
            return $this->customerId > 0;
        }

        public function getCustomerId(): int
        {
            return $this->customerId;
        }
    }
}
