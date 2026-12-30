<?php

declare(strict_types=1);

/*
 * Stand-ins for the thirty bees classes the module's settlement code calls,
 * over one SQLite link: enough of each to run that code as thirty bees
 * would. Each one does what the thirty bees method of the same name does to
 * the rows this module reads; nothing else.
 */

if (!defined('_DB_PREFIX_')) {
    define('_DB_PREFIX_', 'tb_');
    define('_DB_NAME_', 'shop');
}

/** The shop the stand-ins act on, and what they were asked to do. */
final class ShopFixture
{
    public static \PDO $pdo;

    /** @var array<string, mixed> */
    public static array $configuration = [];

    /** @var list<array{order: int, state: int, email: bool, errors: int}> */
    public static array $history = [];

    /** @var list<string> */
    public static array $log = [];

    public static int $locksHeld = 0;

    /** A link like thirty bees' own: PDO's errors silent. */
    public static function reset(): \PDO
    {
        $pdo = new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_SILENT]);
        $pdo->sqliteCreateFunction('GET_LOCK', static function (string $name, int $timeout): int {
            ++self::$locksHeld;
            return 1;
        });
        $pdo->sqliteCreateFunction('RELEASE_LOCK', static function (string $name): int {
            --self::$locksHeld;
            return 1;
        });
        $pdo->exec('CREATE TABLE tb_orders (id_order INTEGER NOT NULL PRIMARY KEY, reference VARCHAR(9) NOT NULL, id_cart INTEGER NOT NULL, id_currency INTEGER NOT NULL, current_state INTEGER NOT NULL, module VARCHAR(255) NOT NULL, total_paid_tax_incl DECIMAL(20,6) NOT NULL, total_paid_real DECIMAL(20,6) NOT NULL DEFAULT 0)');
        $pdo->exec('CREATE TABLE tb_order_payment (id_order_payment INTEGER NOT NULL PRIMARY KEY, order_reference VARCHAR(9) NOT NULL, id_currency INTEGER NOT NULL, transaction_id VARCHAR(254) NOT NULL, amount DECIMAL(20,6) NOT NULL)');
        $pdo->exec('CREATE TABLE tb_currency (id_currency INTEGER NOT NULL PRIMARY KEY, iso_code VARCHAR(3) NOT NULL, decimals INTEGER NOT NULL DEFAULT 1, decimal_places INTEGER NOT NULL DEFAULT 2, conversion_rate DECIMAL(13,6) NOT NULL DEFAULT 1, deleted INTEGER NOT NULL DEFAULT 0)');
        self::$pdo = $pdo;
        self::$configuration = [];
        self::$history = [];
        self::$log = [];
        self::$locksHeld = 0;
        return $pdo;
    }

    /** @return array<string, mixed>|null */
    public static function row(string $sql, array $values): ?array
    {
        $statement = self::$pdo->prepare($sql);
        $statement->execute($values);
        $row = $statement->fetch(\PDO::FETCH_ASSOC);
        return $row === false ? null : $row;
    }
}

final class Db
{
    public static function getInstance(): self
    {
        return new self();
    }

    public function getLink(): \PDO
    {
        return ShopFixture::$pdo;
    }
}

final class Configuration
{
    public static function get(string $name): mixed
    {
        return ShopFixture::$configuration[$name] ?? false;
    }

    public static function getGlobalValue(string $name): mixed
    {
        return ShopFixture::$configuration[$name] ?? false;
    }
}

final class Validate
{
    public static function isLoadedObject(mixed $object): bool
    {
        return is_object($object) && (int) ($object->id ?? 0) > 0;
    }
}

final class PrestaShopLogger
{
    public static function addLog(string $message, int $severity = 1, mixed ...$rest): void
    {
        ShopFixture::$log[] = $message;
    }
}

final class Currency
{
    public int $id = 0;

    public string $iso_code = '';

    public int $decimals = 1;

    public int $decimal_places = 2;

    public float $conversion_rate = 1.0;

    public function __construct(int $id = 0)
    {
        // An ObjectModel loads its row whatever the row's `deleted` says.
        $row = ShopFixture::row('SELECT * FROM tb_currency WHERE id_currency = ?', [$id]);
        if ($row !== null) {
            $this->id = (int) $row['id_currency'];
            $this->iso_code = (string) $row['iso_code'];
            $this->decimals = (int) $row['decimals'];
            $this->decimal_places = (int) $row['decimal_places'];
            $this->conversion_rate = (float) $row['conversion_rate'];
        }
    }

    public function getDisplayPrecision(): int
    {
        return $this->decimals ? $this->decimal_places : 0;
    }

    /** As Currency::getIdByIsoCode: a deleted currency is not found. */
    public static function getIdByIsoCode(string $isoCode, int $idShop = 0): int
    {
        $row = ShopFixture::row('SELECT id_currency FROM tb_currency WHERE iso_code = ? AND deleted = 0', [$isoCode]);
        return (int) ($row['id_currency'] ?? 0);
    }
}

final class Order
{
    public int $id = 0;

    public string $reference = '';

    public int $id_cart = 0;

    public int $id_currency = 0;

    public int $current_state = 0;

    public string $module = '';

    public string $total_paid_tax_incl = '0.000000';

    public float $total_paid_real = 0.0;

    public function __construct(int $id = 0)
    {
        $row = ShopFixture::row('SELECT * FROM tb_orders WHERE id_order = ?', [$id]);
        if ($row !== null) {
            $this->id = (int) $row['id_order'];
            $this->reference = (string) $row['reference'];
            $this->id_cart = (int) $row['id_cart'];
            $this->id_currency = (int) $row['id_currency'];
            $this->current_state = (int) $row['current_state'];
            $this->module = (string) $row['module'];
            $this->total_paid_tax_incl = (string) $row['total_paid_tax_incl'];
            $this->total_paid_real = (float) $row['total_paid_real'];
        }
    }

    /**
     * As Order::addOrderPayment: the payment row in the currency given (the
     * order's own without one), and the order's total_paid_real raised by it
     * (adjustTotalPaidAmount), converted to the order's currency when the
     * payment's is another.
     */
    public function addOrderPayment(float $amount, ?string $method = null, ?string $transactionId = null, ?Currency $currency = null): bool
    {
        $currencyId = $currency !== null ? $currency->id : $this->id_currency;
        ShopFixture::$pdo->prepare('INSERT INTO tb_order_payment (order_reference, id_currency, transaction_id, amount) VALUES (?, ?, ?, ?)')
            ->execute([$this->reference, $currencyId, (string) $transactionId, number_format($amount, 6, '.', '')]);
        if ($currencyId === $this->id_currency) {
            $this->total_paid_real += $amount;
        } else {
            $this->total_paid_real += round($amount / $currency->conversion_rate * (new Currency($this->id_currency))->conversion_rate, 2);
        }
        ShopFixture::$pdo->prepare('UPDATE tb_orders SET total_paid_real = ? WHERE id_order = ?')->execute([number_format($this->total_paid_real, 6, '.', ''), $this->id]);
        return true;
    }
}

final class OrderHistory
{
    public int $id_order = 0;

    private int $state = 0;

    public function changeIdOrderState(int $state, Order|int $order, bool $useExistingPayment = false): void
    {
        $this->state = $state;
        ShopFixture::$pdo->prepare('UPDATE tb_orders SET current_state = ? WHERE id_order = ?')->execute([$state, is_int($order) ? $order : $order->id]);
    }

    public function addWithemail(bool $autodate = true): bool
    {
        ShopFixture::$history[] = ['order' => $this->id_order, 'state' => $this->state, 'email' => true, 'errors' => (int) ShopFixture::$pdo->getAttribute(\PDO::ATTR_ERRMODE)];
        return true;
    }
}
