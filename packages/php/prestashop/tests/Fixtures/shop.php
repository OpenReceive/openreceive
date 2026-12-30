<?php

declare(strict_types=1);

/*
 * Stand-ins for the PrestaShop classes the module's settlement and
 * order-placing code calls, over one SQLite link: enough of each to run that
 * code as PrestaShop 9 would. Each one does what the PrestaShop 9 method of
 * the same name does to the rows this module reads; nothing else.
 */

if (!defined('_PS_VERSION_')) {
    define('_PS_VERSION_', '9.0.0');
    define('_DB_PREFIX_', 'ps_');
    define('_DB_NAME_', 'shop');
    define('_NEW_COOKIE_KEY_', 'def00000-not-a-real-key');
    define('_PS_ROOT_DIR_', '/nonexistent-prestashop');
}

/** The shop the stand-ins act on, and what they were asked to do. */
final class ShopFixture
{
    public static \PDO $pdo;

    /** @var array<string, mixed> */
    public static array $configuration = [];

    /** @var list<array{order: int, state: int, email: bool}> */
    public static array $history = [];

    /** @var list<string> */
    public static array $log = [];

    /** @var list<array{name: string}> */
    public static array $paymentModules = [];

    /** @var list<int> The currencies ticked for the module. */
    public static array $moduleCurrencies = [];

    /** @var array<string, mixed> What the browser posted. */
    public static array $posted = [];

    /** @var list<\Throwable> Thrown, one each, by the next reads of a setting. */
    public static array $failures = [];

    /** @var list<int> The order states that count as paid. */
    public static array $paidStates = [];

    /** Whether the next GET_LOCK is granted. */
    public static bool $lockFree = true;

    public static int $locksHeld = 0;

    public static function reset(): \PDO
    {
        $pdo = new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]);
        $pdo->sqliteCreateFunction('GET_LOCK', static function (string $name, int $timeout): int {
            if (!self::$lockFree) {
                return 0;
            }
            ++self::$locksHeld;
            return 1;
        });
        $pdo->sqliteCreateFunction('RELEASE_LOCK', static function (string $name): int {
            --self::$locksHeld;
            return 1;
        });
        $pdo->exec('CREATE TABLE ps_orders (id_order INTEGER NOT NULL PRIMARY KEY, reference VARCHAR(9) NOT NULL, id_cart INTEGER NOT NULL, id_customer INTEGER NOT NULL DEFAULT 1, id_currency INTEGER NOT NULL, current_state INTEGER NOT NULL, module VARCHAR(255) NOT NULL, secure_key VARCHAR(32) NOT NULL DEFAULT \'\', total_paid_tax_incl DECIMAL(20,6) NOT NULL, total_paid_real DECIMAL(20,6) NOT NULL DEFAULT 0)');
        $pdo->exec('CREATE TABLE ps_order_payment (id_order_payment INTEGER NOT NULL PRIMARY KEY, order_reference VARCHAR(9) NOT NULL, id_currency INTEGER NOT NULL, transaction_id VARCHAR(254) NOT NULL, amount DECIMAL(20,6) NOT NULL)');
        $pdo->exec('CREATE TABLE ps_currency (id_currency INTEGER NOT NULL PRIMARY KEY, iso_code VARCHAR(3) NOT NULL, "precision" INTEGER NOT NULL DEFAULT 2, conversion_rate DECIMAL(13,6) NOT NULL DEFAULT 1, deleted INTEGER NOT NULL DEFAULT 0)');
        self::$pdo = $pdo;
        self::$configuration = [];
        self::$history = [];
        self::$log = [];
        self::$paymentModules = [];
        self::$moduleCurrencies = [];
        self::$posted = [];
        self::$failures = [];
        self::$paidStates = [];
        Context::reset();
        self::$lockFree = true;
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

/** What stands in for the end of a request: Tools::redirect sends the header and exits. */
final class ShopRedirect extends \RuntimeException
{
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

    public function getValue(string $sql, bool $useCache = true): mixed
    {
        return ShopFixture::$pdo->query($sql)->fetchColumn();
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
        if (ShopFixture::$failures !== []) {
            throw array_shift(ShopFixture::$failures);
        }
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

function pSQL(string $text): string
{
    return str_replace("'", "''", $text);
}

final class Tools
{
    public static function redirect(string $url): never
    {
        throw new ShopRedirect($url);
    }

    public static function isSubmit(string $name): bool
    {
        return isset(ShopFixture::$posted[$name]);
    }

    public static function getValue(string $name): mixed
    {
        return ShopFixture::$posted[$name] ?? false;
    }

    public static function getAdminTokenLite(string $tab): string
    {
        return 'token';
    }
}

final class Currency
{
    public int $id = 0;

    public string $iso_code = '';

    public int $precision = 2;

    public float $conversion_rate = 1.0;

    public function __construct(int $id = 0)
    {
        // An ObjectModel loads its row whatever the row's `deleted` says.
        $row = ShopFixture::row('SELECT * FROM ps_currency WHERE id_currency = ?', [$id]);
        if ($row !== null) {
            $this->id = (int) $row['id_currency'];
            $this->iso_code = (string) $row['iso_code'];
            $this->precision = (int) $row['precision'];
            $this->conversion_rate = (float) $row['conversion_rate'];
        }
    }

    public static function getIdByIsoCode(string $isoCode, int $idShop = 0, bool $forceRefreshCache = false, bool $includeDeleted = false): int
    {
        $row = ShopFixture::row('SELECT id_currency FROM ps_currency WHERE iso_code = ?' . ($includeDeleted ? '' : ' AND deleted = 0') . ' ORDER BY deleted, id_currency', [$isoCode]);
        return (int) ($row['id_currency'] ?? 0);
    }
}

final class Order
{
    public int $id = 0;

    public string $reference = '';

    public int $id_cart = 0;

    public int $id_customer = 0;

    public int $id_currency = 0;

    public int $current_state = 0;

    public string $module = '';

    public string $secure_key = '';

    public string $total_paid_tax_incl = '0.000000';

    public float $total_paid_real = 0.0;

    public function __construct(int $id = 0)
    {
        $row = ShopFixture::row('SELECT * FROM ps_orders WHERE id_order = ?', [$id]);
        if ($row !== null) {
            $this->id = (int) $row['id_order'];
            $this->reference = (string) $row['reference'];
            $this->id_cart = (int) $row['id_cart'];
            $this->id_customer = (int) $row['id_customer'];
            $this->id_currency = (int) $row['id_currency'];
            $this->current_state = (int) $row['current_state'];
            $this->module = (string) $row['module'];
            $this->secure_key = (string) $row['secure_key'];
            $this->total_paid_tax_incl = (string) $row['total_paid_tax_incl'];
            $this->total_paid_real = (float) $row['total_paid_real'];
        }
    }

    /** As Order::hasBeenPaid: the order reached a state that counts as paid. */
    public function hasBeenPaid(): bool
    {
        return in_array($this->current_state, ShopFixture::$paidStates, true);
    }

    public static function getIdByCartId(int $cartId): int|false
    {
        $row = ShopFixture::row('SELECT id_order FROM ps_orders WHERE id_cart = ? ORDER BY id_order', [$cartId]);
        return $row === null ? false : (int) $row['id_order'];
    }

    /**
     * As Order::addOrderPayment: the payment row in the currency given (the
     * order's own without one), and the order's total_paid_real raised by it,
     * converted to the order's currency when the payment's is another.
     */
    public function addOrderPayment(float $amount, ?string $method = null, ?string $transactionId = null, ?Currency $currency = null): bool
    {
        $currencyId = $currency !== null ? $currency->id : $this->id_currency;
        ShopFixture::$pdo->prepare('INSERT INTO ps_order_payment (order_reference, id_currency, transaction_id, amount) VALUES (?, ?, ?, ?)')
            ->execute([$this->reference, $currencyId, (string) $transactionId, number_format($amount, 6, '.', '')]);
        if ($currencyId === $this->id_currency) {
            $this->total_paid_real += $amount;
        } else {
            $this->total_paid_real += round($amount / $currency->conversion_rate * (new Currency($this->id_currency))->conversion_rate, 2);
        }
        ShopFixture::$pdo->prepare('UPDATE ps_orders SET total_paid_real = ? WHERE id_order = ?')->execute([number_format($this->total_paid_real, 6, '.', ''), $this->id]);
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
        ShopFixture::$pdo->prepare('UPDATE ps_orders SET current_state = ? WHERE id_order = ?')->execute([$state, is_int($order) ? $order : $order->id]);
    }

    public function addWithemail(bool $autodate = true): bool
    {
        ShopFixture::$history[] = ['order' => $this->id_order, 'state' => $this->state, 'email' => true];
        return true;
    }
}

final class Customer
{
    public int $id = 0;

    public string $secure_key = '';

    /** Whether this browser's session is the customer's: signed in, or a guest still in their checkout. */
    public bool $logged = false;

    public bool $is_guest = false;

    /** As Customer::isLogged: a guest's session counts only when asked for. */
    public function isLogged(bool $withGuest = false): bool
    {
        if (!$withGuest && $this->is_guest) {
            return false;
        }
        return $this->logged && $this->id > 0;
    }

    public function __construct(int $id = 0)
    {
        // Customers 1 to 99 exist.
        if ($id >= 1 && $id <= 99) {
            $this->id = $id;
            $this->secure_key = 'key-of-customer-' . $id;
        }
    }
}

/** PrestaShop's encrypted cookie: a value never set reads as false. */
final class Cookie
{
    /** @var array<string, mixed> */
    private array $values = [];

    public function __get(string $name): mixed
    {
        return $this->values[$name] ?? false;
    }

    public function __set(string $name, mixed $value): void
    {
        $this->values[$name] = $value;
    }

    public function __isset(string $name): bool
    {
        return isset($this->values[$name]);
    }
}

final class Link
{
    /** @param array<string, mixed> $params */
    public function getModuleLink(string $module, string $controller, array $params = [], ?bool $ssl = null): string
    {
        return 'https://shop.example/module/' . $module . '/' . $controller;
    }
}

/** The request's context: this browser's cookie and customer. */
final class Context
{
    public Cookie $cookie;

    public Link $link;

    public ?Customer $customer = null;

    private static ?Context $instance = null;

    public static function getContext(): self
    {
        if (self::$instance === null) {
            self::$instance = new self();
            self::$instance->cookie = new Cookie();
            self::$instance->link = new Link();
        }
        return self::$instance;
    }

    /** A new browser. */
    public static function reset(): void
    {
        self::$instance = null;
    }
}

final class Cart
{
    public const BOTH = 3;

    public int $id = 0;

    public int $id_customer = 1;

    public int $id_currency = 1;

    public int $id_address_delivery = 5;

    public int $id_address_invoice = 5;

    public int $products = 1;

    public float $total = 50.0;

    public function nbProducts(): int
    {
        return $this->products;
    }

    public function getOrderTotal(bool $withTaxes = true, int $type = self::BOTH): float
    {
        return $this->total;
    }
}

final class Module
{
    /** @return list<array{name: string}> */
    public static function getPaymentModules(): array
    {
        return ShopFixture::$paymentModules;
    }
}

/**
 * The base of the module's class: validateOrder makes the order, as
 * PaymentModule::validateOrder does, and the display* helpers print their
 * text as HTML, unescaped, as Module's do.
 */
class PaymentModule
{
    public string $name = '';

    public int $id = 77;

    public bool $active = true;

    public int $currentOrder = 0;

    public string $tab = '';

    public string $version = '';

    public string $author = '';

    public int $need_instance = 0;

    /** @var array<string, string> */
    public array $ps_versions_compliancy = [];

    /** @var list<string> */
    public array $controllers = [];

    public bool $currencies = false;

    public string $currencies_mode = '';

    public bool $bootstrap = false;

    public string $displayName = '';

    public string $description = '';

    public string $confirmUninstall = '';

    public string $_path = '/modules/openreceive/';

    /** @var list<array{cart: int, state: int, total: float, currency: int, key: string}> */
    public array $validated = [];

    public function __construct()
    {
    }

    public function validateOrder(int $cartId, int $state, float $total, string $method, ?string $message, array $extra, int $currencyId, bool $dontTouchAmount, string $secureKey): bool
    {
        if (Order::getIdByCartId($cartId) !== false) {
            throw new \RuntimeException('Cart cannot be loaded or an order has already been placed using this cart');
        }
        $this->validated[] = ['cart' => $cartId, 'state' => $state, 'total' => $total, 'currency' => $currencyId, 'key' => $secureKey];
        ShopFixture::$pdo->prepare('INSERT INTO ps_orders (reference, id_cart, id_currency, current_state, module, secure_key, total_paid_tax_incl) VALUES (?, ?, ?, ?, ?, ?, ?)')
            ->execute(['REF' . $cartId, $cartId, $currencyId, $state, $this->name, $secureKey, number_format($total, 6, '.', '')]);
        $this->currentOrder = (int) ShopFixture::$pdo->lastInsertId();
        return true;
    }

    /** @return list<array{id_currency: int}> The currencies ticked for the module. */
    public function getCurrency(int $currencyId): array
    {
        return array_map(static fn (int $id): array => ['id_currency' => $id], ShopFixture::$moduleCurrencies);
    }

    public function displayError(string $text): string
    {
        return '<div class="alert alert-danger">' . $text . '</div>';
    }

    public function displayWarning(string $text): string
    {
        return '<div class="alert alert-warning">' . $text . '</div>';
    }

    public function displayConfirmation(string $text): string
    {
        return '<div class="alert alert-success">' . $text . '</div>';
    }

    public function displayInformation(string $text): string
    {
        return '<div class="alert alert-info">' . $text . '</div>';
    }
}

class ModuleFrontController
{
    public \stdClass $context;

    /** @var PaymentModule */
    public $module;
}

final class HelperForm
{
    public mixed $module = null;

    public string $name_controller = '';

    public string $token = '';

    public string $currentIndex = '';

    public int $default_form_language = 0;

    public string $submit_action = '';

    /** @var array<string, string> */
    public array $fields_value = [];

    /** @param list<array<string, mixed>> $forms */
    public function generateForm(array $forms): string
    {
        return '<form></form>';
    }
}

final class AdminController
{
    public static string $currentIndex = 'index.php?controller=AdminModules';
}

/** Stands in for the shop's cipher: enough to tell a stored code from a plain one. */
final class PhpEncryption
{
    public function __construct(string $key)
    {
    }

    public function encrypt(string $plain): string
    {
        return 'sealed:' . $plain;
    }

    public function decrypt(string $stored): string|false
    {
        return str_starts_with($stored, 'sealed:') ? substr($stored, 7) : false;
    }
}
