<?php

declare(strict_types=1);

namespace OpenReceive\Shopware\Tests\Fixtures;

use Doctrine\DBAL\Connection;
use Doctrine\DBAL\DriverManager;
use Doctrine\DBAL\ParameterType;
use OpenReceive\Shopware\OpenReceive\Orders;
use OpenReceive\Shopware\Payment\LightningPaymentHandler;
use OpenReceive\Shopware\Storage\DbalConnection;
use OpenReceive\Storage\PaymentsSchema;

/**
 * The parts of Shopware's schema the plugin reads, with the columns it
 * reads, on SQLite or (when OPENRECEIVE_TEST_MYSQL_DSN is set, as in CI's
 * php-engine job) MySQL; plus the engine's two tables. Ids are 16 binary
 * bytes, as in Shopware.
 */
final class Shop
{
    public const SALES_CHANNEL = '98432def39fc4624b33213a56b8c944d';
    public const LANGUAGE = '2fbb5fe2e29a4d70aa5854ce7ce3e20b';
    public const OTHER_METHOD = 'OtherVendor\\Payment\\InvoiceHandler';

    /** @var array<string, string> technical name => state id (hex) */
    public array $transactionStates = [];

    /** @var array<string, string> technical name => state id (hex) */
    public array $orderStates = [];

    public string $method;

    public string $otherMethod;

    public string $currency;

    private int $clock = 0;

    private function __construct(public readonly Connection $connection)
    {
    }

    /** @return iterable<string, array{0: string}> */
    public static function drivers(): iterable
    {
        yield 'sqlite' => ['sqlite'];
        if (getenv('OPENRECEIVE_TEST_MYSQL_DSN') !== false) {
            yield 'mysql' => ['mysql'];
        }
    }

    public static function open(string $driver): self
    {
        if ($driver === 'sqlite') {
            $connection = DriverManager::getConnection(['driver' => 'pdo_sqlite', 'memory' => true]);
        } else {
            $dsn = (string) getenv('OPENRECEIVE_TEST_MYSQL_DSN');
            preg_match('/host=([^;]+)/', $dsn, $host);
            preg_match('/port=([0-9]+)/', $dsn, $port);
            preg_match('/dbname=([^;]+)/', $dsn, $name);
            $connection = DriverManager::getConnection([
                'driver' => 'pdo_mysql',
                'host' => $host[1] ?? '127.0.0.1',
                'port' => (int) ($port[1] ?? 3306),
                'dbname' => $name[1] ?? 'openreceive_test',
                'user' => (string) getenv('OPENRECEIVE_TEST_MYSQL_USER'),
                'password' => (string) getenv('OPENRECEIVE_TEST_MYSQL_PASSWORD'),
                'charset' => 'utf8mb4',
            ]);
        }
        $shop = new self($connection);
        $shop->build($driver === 'mysql');
        return $shop;
    }

    public function engineConnection(): DbalConnection
    {
        return new DbalConnection($this->connection);
    }

    /**
     * An order with one transaction; returns [order id, transaction id, deep-link code].
     *
     * @return array{0: string, 1: string, 2: string}
     */
    public function order(
        string $transactionState = 'open',
        string $orderState = 'open',
        ?string $method = null,
        string $amount = '{"unitPrice":23.99,"quantity":1,"totalPrice":23.99,"calculatedTaxes":[]}',
        ?string $customerId = null,
    ): array {
        $orderId = bin2hex(random_bytes(16));
        $code = bin2hex(random_bytes(16));
        $this->insert('`order`', [
            'id' => hex2bin($orderId),
            'version_id' => hex2bin(Orders::LIVE_VERSION),
            'state_id' => hex2bin($this->orderStates[$orderState]),
            'order_number' => (string) (10000 + random_int(1, 89999)),
            'deep_link_code' => $code,
            'total_rounding' => '{"decimals":2,"interval":0.01,"roundForNet":true}',
            'sales_channel_id' => hex2bin(self::SALES_CHANNEL),
            'language_id' => hex2bin(self::LANGUAGE),
            'currency_id' => hex2bin($this->currency),
            'created_at' => $this->now(),
        ]);
        $this->insert('order_customer', [
            'id' => random_bytes(16),
            'version_id' => hex2bin(Orders::LIVE_VERSION),
            'order_id' => hex2bin($orderId),
            'order_version_id' => hex2bin(Orders::LIVE_VERSION),
            'customer_id' => $customerId === null ? null : hex2bin($customerId),
        ]);
        $transactionId = $this->transaction($orderId, $transactionState, $method, $amount);
        return [$orderId, $transactionId, $code];
    }

    /**
     * Adds a currency to the sales channel and places the orders made after
     * this in it, as a shop that sells in that currency does.
     */
    public function sellIn(string $isoCode): void
    {
        $this->currency = bin2hex(random_bytes(16));
        $this->insert('currency', ['id' => hex2bin($this->currency), 'iso_code' => $isoCode]);
        $this->insert('sales_channel_currency', ['sales_channel_id' => hex2bin(self::SALES_CHANNEL), 'currency_id' => hex2bin($this->currency)]);
    }

    /** A further transaction on the order, newer than its others. */
    public function transaction(string $orderId, string $state = 'open', ?string $method = null, string $amount = '{"unitPrice":23.99,"quantity":1,"totalPrice":23.99,"calculatedTaxes":[]}'): string
    {
        $transactionId = bin2hex(random_bytes(16));
        $this->insert('order_transaction', [
            'id' => hex2bin($transactionId),
            'version_id' => hex2bin(Orders::LIVE_VERSION),
            'order_id' => hex2bin($orderId),
            'order_version_id' => hex2bin(Orders::LIVE_VERSION),
            'payment_method_id' => hex2bin($method ?? $this->method),
            'amount' => $amount,
            'state_id' => hex2bin($this->transactionStates[$state]),
            'created_at' => $this->now(),
        ]);
        return $transactionId;
    }

    public function transactionState(string $transactionId): string
    {
        return (string) $this->connection->fetchOne(
            'SELECT s.technical_name FROM order_transaction t INNER JOIN state_machine_state s ON s.id = t.state_id WHERE t.id = ?',
            [hex2bin($transactionId)],
            [ParameterType::BINARY],
        );
    }

    public function setTransactionState(string $transactionId, string $state): void
    {
        $this->connection->executeStatement(
            'UPDATE order_transaction SET state_id = ? WHERE id = ?',
            [hex2bin($this->transactionStates[$state]), hex2bin($transactionId)],
            [ParameterType::BINARY, ParameterType::BINARY],
        );
    }

    /** The transaction's total changes, as when the order is edited and its payment started again. */
    public function setTransactionAmount(string $transactionId, string $totalPrice): void
    {
        $this->connection->executeStatement(
            'UPDATE order_transaction SET amount = ? WHERE id = ?',
            ['{"unitPrice":' . $totalPrice . ',"quantity":1,"totalPrice":' . $totalPrice . ',"calculatedTaxes":[]}', hex2bin($transactionId)],
            [ParameterType::STRING, ParameterType::BINARY],
        );
    }

    /** The order moves to another currency of the shop. */
    public function setOrderCurrency(string $orderId, string $isoCode): void
    {
        $currency = random_bytes(16);
        $this->insert('currency', ['id' => $currency, 'iso_code' => $isoCode]);
        $this->connection->executeStatement(
            'UPDATE `order` SET currency_id = ? WHERE id = ?',
            [$currency, hex2bin($orderId)],
            [ParameterType::BINARY, ParameterType::BINARY],
        );
    }

    /** @return array<string, mixed> the transaction's custom fields */
    public function customFields(string $transactionId): array
    {
        $fields = json_decode((string) $this->connection->fetchOne('SELECT custom_fields FROM order_transaction WHERE id = ?', [hex2bin($transactionId)], [ParameterType::BINARY]), true);
        return is_array($fields) ? $fields : [];
    }

    /** What the DAL's update of a transaction's custom fields does: merges them into the stored JSON. */
    public function mergeCustomFields(string $transactionId, array $fields): void
    {
        $this->connection->executeStatement(
            'UPDATE order_transaction SET custom_fields = ? WHERE id = ?',
            [json_encode($fields + $this->customFields($transactionId), JSON_THROW_ON_ERROR), hex2bin($transactionId)],
            [ParameterType::STRING, ParameterType::BINARY],
        );
    }

    /** Removes the state machine's `paid_partially` transition out of a state (Shopware 6.6 has none out of `reminded`). */
    public function dropPaidPartiallyTransitionFrom(string $state): void
    {
        $this->connection->executeStatement(
            "DELETE FROM state_machine_transition WHERE action_name = 'paid_partially' AND from_state_id = ?",
            [hex2bin($this->transactionStates[$state])],
            [ParameterType::BINARY],
        );
    }

    public function setOrderState(string $orderId, string $state): void
    {
        $this->connection->executeStatement(
            'UPDATE `order` SET state_id = ? WHERE id = ?',
            [hex2bin($this->orderStates[$state]), hex2bin($orderId)],
            [ParameterType::BINARY, ParameterType::BINARY],
        );
    }

    /** Removes the state machine's `paid` transition out of a state (a shop that changed its state machine). */
    public function dropPaidTransitionFrom(string $state): void
    {
        $this->connection->executeStatement(
            "DELETE FROM state_machine_transition WHERE action_name = 'paid' AND from_state_id = ?",
            [hex2bin($this->transactionStates[$state])],
            [ParameterType::BINARY],
        );
    }

    public function addPaidTransitionFrom(string $state): void
    {
        $this->transition($this->machine('order_transaction.state'), 'paid', $state, 'paid');
    }

    /** @return list<array<string, mixed>> */
    public function payments(string $orderId): array
    {
        return $this->connection->fetchAllAssociative(
            'SELECT payment_hash, status FROM ' . PaymentsSchema::DEFAULT_TABLE . ' WHERE reference = ? ORDER BY id',
            [$orderId],
        );
    }

    private function build(bool $mysql): void
    {
        $id = $mysql ? 'BINARY(16)' : 'BLOB';
        foreach ([
            'order_transaction', 'order_customer', '`order`', 'state_machine_transition', 'state_machine_state', 'state_machine',
            'payment_method', 'sales_channel_currency', 'currency', 'sales_channel_domain',
        ] as $table) {
            $this->connection->executeStatement('DROP TABLE IF EXISTS ' . $table);
        }
        foreach (PaymentsSchema::dropStatements() as $statement) {
            $this->connection->executeStatement($statement);
        }
        PaymentsSchema::migrate($this->engineConnection());
        $this->connection->executeStatement("CREATE TABLE state_machine (id {$id} NOT NULL PRIMARY KEY, technical_name VARCHAR(255) NOT NULL)");
        $this->connection->executeStatement("CREATE TABLE state_machine_state (id {$id} NOT NULL PRIMARY KEY, technical_name VARCHAR(255) NOT NULL, state_machine_id {$id} NOT NULL)");
        $this->connection->executeStatement("CREATE TABLE state_machine_transition (id {$id} NOT NULL PRIMARY KEY, action_name VARCHAR(255) NOT NULL, state_machine_id {$id} NOT NULL, from_state_id {$id} NOT NULL, to_state_id {$id} NOT NULL)");
        $this->connection->executeStatement("CREATE TABLE payment_method (id {$id} NOT NULL PRIMARY KEY, handler_identifier VARCHAR(255) NOT NULL)");
        $this->connection->executeStatement("CREATE TABLE currency (id {$id} NOT NULL PRIMARY KEY, iso_code VARCHAR(3) NOT NULL)");
        $this->connection->executeStatement("CREATE TABLE sales_channel_currency (sales_channel_id {$id} NOT NULL, currency_id {$id} NOT NULL)");
        $this->connection->executeStatement("CREATE TABLE sales_channel_domain (id {$id} NOT NULL PRIMARY KEY, sales_channel_id {$id} NOT NULL, language_id {$id} NOT NULL, url VARCHAR(255) NOT NULL, created_at VARCHAR(32) NOT NULL)");
        $this->connection->executeStatement(
            "CREATE TABLE `order` (id {$id} NOT NULL, version_id {$id} NOT NULL, state_id {$id} NOT NULL, order_number VARCHAR(64), deep_link_code VARCHAR(32),"
            . " total_rounding TEXT, sales_channel_id {$id} NOT NULL, language_id {$id} NOT NULL, currency_id {$id} NOT NULL, created_at VARCHAR(32) NOT NULL, PRIMARY KEY (id, version_id))"
        );
        $this->connection->executeStatement("CREATE TABLE order_customer (id {$id} NOT NULL, version_id {$id} NOT NULL, order_id {$id} NOT NULL, order_version_id {$id} NOT NULL, customer_id {$id} NULL, PRIMARY KEY (id, version_id))");
        $this->connection->executeStatement(
            "CREATE TABLE order_transaction (id {$id} NOT NULL, version_id {$id} NOT NULL, order_id {$id} NOT NULL, order_version_id {$id} NOT NULL,"
            . " payment_method_id {$id} NOT NULL, amount TEXT NOT NULL, custom_fields TEXT NULL, state_id {$id} NOT NULL, created_at VARCHAR(32) NOT NULL, PRIMARY KEY (id, version_id))"
        );

        $transactions = $this->machine('order_transaction.state');
        foreach (['open', 'paid', 'paid_partially', 'cancelled', 'reminded', 'failed', 'in_progress', 'unconfirmed', 'refunded', 'authorized', 'chargeback'] as $state) {
            $this->transactionStates[$state] = $this->state($transactions, $state);
        }
        // Shopware's default order_transaction.state transitions named `paid`.
        foreach (['open', 'reminded', 'paid_partially', 'in_progress', 'failed', 'cancelled', 'unconfirmed', 'authorized'] as $from) {
            $this->transition($transactions, 'paid', $from, 'paid');
        }
        // And those named `paid_partially`.
        foreach (['open', 'reminded', 'in_progress', 'failed', 'unconfirmed'] as $from) {
            $this->transition($transactions, 'paid_partially', $from, 'paid_partially');
        }
        $orders = $this->machine('order.state');
        foreach (['open', 'in_progress', 'completed', 'cancelled'] as $state) {
            $this->orderStates[$state] = $this->state($orders, $state);
        }
        $this->method = $this->paymentMethod(LightningPaymentHandler::class);
        $this->otherMethod = $this->paymentMethod(self::OTHER_METHOD);
        $this->currency = bin2hex(random_bytes(16));
        $this->insert('currency', ['id' => hex2bin($this->currency), 'iso_code' => 'USD']);
        $this->insert('sales_channel_currency', ['sales_channel_id' => hex2bin(self::SALES_CHANNEL), 'currency_id' => hex2bin($this->currency)]);
        $this->insert('sales_channel_domain', [
            'id' => random_bytes(16),
            'sales_channel_id' => hex2bin(self::SALES_CHANNEL),
            'language_id' => hex2bin(self::LANGUAGE),
            'url' => 'http://shop.example/en',
            'created_at' => $this->now(),
        ]);
    }

    private function machine(string $name): string
    {
        $existing = $this->connection->fetchOne('SELECT id FROM state_machine WHERE technical_name = ?', [$name]);
        if (is_string($existing)) {
            return bin2hex($existing);
        }
        $id = bin2hex(random_bytes(16));
        $this->insert('state_machine', ['id' => hex2bin($id), 'technical_name' => $name]);
        return $id;
    }

    private function state(string $machine, string $name): string
    {
        $id = bin2hex(random_bytes(16));
        $this->insert('state_machine_state', ['id' => hex2bin($id), 'technical_name' => $name, 'state_machine_id' => hex2bin($machine)]);
        return $id;
    }

    private function transition(string $machine, string $action, string $from, string $to): void
    {
        $this->insert('state_machine_transition', [
            'id' => random_bytes(16),
            'action_name' => $action,
            'state_machine_id' => hex2bin($machine),
            'from_state_id' => hex2bin($this->transactionStates[$from]),
            'to_state_id' => hex2bin($this->transactionStates[$to]),
        ]);
    }

    private function paymentMethod(string $handler): string
    {
        $id = bin2hex(random_bytes(16));
        $this->insert('payment_method', ['id' => hex2bin($id), 'handler_identifier' => $handler]);
        return $id;
    }

    /** Creation times one second apart, so "newest transaction" is never a tie. */
    private function now(): string
    {
        return gmdate('Y-m-d H:i:s', 1_800_000_000 + $this->clock++);
    }

    /** @param array<string, mixed> $row every `id` and `*_id` column holds binary bytes */
    private function insert(string $table, array $row): void
    {
        $types = [];
        foreach ($row as $column => $value) {
            $types[] = match (true) {
                $value === null => ParameterType::NULL,
                $column === 'id' || str_ends_with($column, '_id') => ParameterType::BINARY,
                default => ParameterType::STRING,
            };
        }
        $this->connection->executeStatement(
            'INSERT INTO ' . $table . ' (' . implode(', ', array_keys($row)) . ') VALUES (' . implode(', ', array_fill(0, count($row), '?')) . ')',
            array_values($row),
            $types,
        );
    }
}
