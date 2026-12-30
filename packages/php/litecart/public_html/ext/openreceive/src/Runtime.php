<?php

declare(strict_types=1);

namespace OpenReceiveLiteCart;

use OpenReceive\Nwc\Errors;
use OpenReceive\Rates\Rates;
use OpenReceive\Server\Engine;
use OpenReceive\Server\ReturnAttempts;
use OpenReceive\Server\Service;
use OpenReceive\Storage\PaymentRepository;
use OpenReceive\Storage\PaymentsSchema;
use OpenReceive\Storage\SqlPaymentRepository;
use OpenReceive\Swap\LscUri;

/**
 * Everything the module wires into LiteCart: the sealed codes, the order
 * status an unpaid order waits in, the engine's tables in LiteCart's
 * database, the checkout HTML and the engine itself.
 */
final class Runtime
{
    public const VERSION = '0.6.21';

    /** The payment module, as LiteCart names it: includes/modules/payment/pm_openreceive.inc.php. */
    public const MODULE = 'pm_openreceive';

    /** The job that runs the reconcile pass: includes/modules/jobs/job_openreceive.inc.php. */
    public const JOB = 'job_openreceive';

    /** How an order names this payment option: the module and its one option. */
    public const OPTION = self::MODULE . ':lightning';

    /** Settings that hold a code, and the engine's names for them. */
    public const SECRET_KEYS = ['nwc_uri' => 'NWC_URI', 'lsc_uri_primary' => 'LSC_URI_PRIMARY'];

    public const DEFAULT_NAME = 'Bitcoin Lightning';

    public const SWAP_NAME = 'Bitcoin & stablecoins';

    public const AWAITING_NAME = 'Awaiting Bitcoin payment';

    /** The path the engine sees its routes under; the browser reaches them through ajax/openreceive_callback. */
    public const ENGINE_PREFIX = '/openreceive';

    /** The module's own rows in the engine's key-value table start with this. */
    private const META = 'litecart:';

    private const AWAITING_KEY = 'awaiting_status_id';

    private static ?Engine $engine = null;

    private static ?MysqliConnection $connection = null;

    /** The order key the current web request carries; see Host::authorize. */
    public static string $orderKey = '';

    /** @return array<string, string> setting name => code, decrypted; '' when unset */
    public static function codes(): array
    {
        $codes = [];
        foreach (self::savedCodes() as $key => $code) {
            if ($code === null) {
                throw new \RuntimeException('The saved ' . self::SECRET_KEYS[$key] . ' cannot be decrypted with the key in data/openreceive.inc.php. Save the code again.');
            }
            $codes[$key] = $code;
        }
        return $codes;
    }

    /** @return array<string, string|null> setting name => code; '' when unset, null when the key file no longer opens it */
    private static function savedCodes(): array
    {
        $codes = [];
        foreach (array_keys(self::SECRET_KEYS) as $key) {
            $stored = self::meta($key);
            $plain = $stored === '' ? '' : Codes::open($stored, self::shopFile()->key());
            $codes[$key] = $plain === null ? null : trim($plain);
        }
        return $codes;
    }

    /**
     * The environment a new wallet code is checked in: the codes as they
     * will be once this save is through. A typed code stands in for the
     * saved one, which is not read at all, so a code the key file no longer
     * opens can be replaced. A saved code that cannot be opened and is not
     * being replaced is left out; codes() goes on naming it until it is.
     *
     * @param array<string, string> $typed setting name => code, no blanks
     * @param array<string, string|null> $saved from savedCodes()
     * @param array<string, mixed> $env the process environment
     * @return array<string, mixed>
     */
    public static function environmentAfterSave(array $typed, array $saved, array $env): array
    {
        foreach (self::SECRET_KEYS as $key => $name) {
            $env[$name] = $typed[$key] ?? $saved[$key] ?? '';
        }
        unset($env['LSC_URI_BACKUP']);
        return $env;
    }

    /**
     * Saves the codes, one or both. A wallet code is saved only after the
     * wallet answered as receive-only, a swap code only when it reads as one. The command line and the settings page
     * both come here.
     *
     * @param array<string, string> $codes setting name => code; a blank code keeps the saved one
     */
    public static function saveCodes(array $codes): void
    {
        $codes = array_filter(
            array_map(static fn (string $code): string => trim($code), array_intersect_key($codes, self::SECRET_KEYS)),
            static fn (string $code): bool => $code !== '',
        );
        if ($codes === []) {
            return;
        }
        if (isset($codes['lsc_uri_primary'])) {
            // A swap code that cannot be read would take every checkout down with it, Lightning too.
            LscUri::parse($codes['lsc_uri_primary']);
        }
        self::migrate();
        if (isset($codes['nwc_uri'])) {
            Service::fromEnvironment(self::environmentAfterSave($codes, self::savedCodes(), Service::processEnvironment()), self::currencies(), walletInfoCacheSeconds: 0);
        }
        $key = self::shopFile()->ensureKey();
        foreach ($codes as $name => $code) {
            self::setMeta($name, Codes::seal($code, $key));
        }
        self::$engine = null;
    }

    /** Forgets both codes: uninstalling the module removes them. */
    public static function forgetCodes(): void
    {
        foreach (array_keys(self::SECRET_KEYS) as $name) {
            self::setMeta($name, '');
        }
        self::$engine = null;
    }

    public static function shopFile(): ShopFile
    {
        return new ShopFile(dirname(__DIR__, 3) . '/data/openreceive.inc.php');
    }

    /** One of the module's own values, '' when it was never set or the tables are not there yet. */
    private static function meta(string $key): string
    {
        try {
            $rows = self::connection()->query('SELECT value FROM ' . self::metaTable() . ' WHERE `key` = ?', [self::META . $key]);
        } catch (\mysqli_sql_exception $error) {
            if ($error->getCode() === 1146) {
                return '';
            }
            throw $error;
        }
        return (string) ($rows[0]['value'] ?? '');
    }

    private static function setMeta(string $key, string $value): void
    {
        self::connection()->execute(
            'INSERT INTO ' . self::metaTable() . ' (`key`, value, rev) VALUES (?, ?, 0) ON DUPLICATE KEY UPDATE value = ?',
            [self::META . $key, $value, $value],
        );
    }

    /** Unix seconds of the last finished reconcile pass; 0 for never. */
    public static function lastPass(): int
    {
        return (int) self::meta(PassStatus::SETTING);
    }

    /** @return array<string, string> The payment module's saved settings; empty while it is not installed. */
    public static function settings(): array
    {
        $row = self::module(self::MODULE);
        $settings = $row === null ? null : json_decode($row['settings'], true);
        return is_array($settings) ? array_map(strval(...), array_filter($settings, is_scalar(...))) : [];
    }

    /** @return array{status: int, settings: string}|null A LiteCart module's row, null while it is not installed. */
    public static function module(string $id): ?array
    {
        $row = self::connection()->query('SELECT status, settings FROM `' . DB_TABLE_PREFIX . 'modules` WHERE module_id = ?', [$id])[0] ?? null;
        return $row === null ? null : ['status' => (int) $row['status'], 'settings' => (string) $row['settings']];
    }

    /** The payment option's name at checkout and on the order: the merchant's, or one that fits the saved codes. */
    public static function paymentName(): string
    {
        $name = trim(strip_tags(self::settings()['name'] ?? ''));
        if ($name !== '') {
            return $name;
        }
        return self::meta('lsc_uri_primary') !== '' ? self::SWAP_NAME : self::DEFAULT_NAME;
    }

    /** Whether checkout offers the payment option: a wallet code is saved. */
    public static function ready(): bool
    {
        try {
            return self::codes()['nwc_uri'] !== '';
        } catch (\Throwable) {
            return false;
        }
    }

    /**
     * The engine's environment: the process environment for OpenReceive's
     * optional knobs, with the codes only from the module's own storage.
     *
     * @return array<string, mixed>
     */
    public static function environment(): array
    {
        $env = Service::processEnvironment();
        foreach (self::codes() as $key => $code) {
            $env[self::SECRET_KEYS[$key]] = $code;
        }
        unset($env['LSC_URI_BACKUP']);
        return $env;
    }

    /** @return list<string> The shop's enabled currencies the price feeds quote, the store's own first; USD when there are none. */
    public static function currencies(): array
    {
        $codes = array_values(array_filter(self::storeCurrencies(), self::quoted(...)));
        return $codes === [] ? ['USD'] : $codes;
    }

    /** @return list<string> The shop's enabled currencies the price feeds never quote: OpenReceive is hidden in these. */
    public static function unquotedCurrencies(): array
    {
        return array_values(array_filter(self::storeCurrencies(), static fn (string $code): bool => !self::quoted($code)));
    }

    /**
     * Whether the price feeds quote BTC in this currency. A fixed list, so
     * checkout can ask without a network call or an engine.
     */
    public static function quoted(string $code): bool
    {
        return in_array(strtolower(trim($code)), explode(',', Rates::PRICE_FEED_VS_CURRENCIES), true);
    }

    /** @return list<string> */
    private static function storeCurrencies(): array
    {
        $rows = self::connection()->query('SELECT code FROM `' . DB_TABLE_PREFIX . 'currencies` WHERE status <> 0 ORDER BY code <> ?, priority, code', [(string) \settings::get('store_currency_code')]);
        return array_values(array_unique(array_map(static fn (array $row): string => strtoupper((string) $row['code']), $rows)));
    }

    /** The places after the point LiteCart rounds this currency to. */
    public static function decimals(string $currency): int
    {
        $row = self::connection()->query('SELECT decimals FROM `' . DB_TABLE_PREFIX . 'currencies` WHERE code = ?', [$currency])[0] ?? null;
        return $row === null ? 2 : (int) $row['decimals'];
    }

    /** @param array<string, mixed>|null $env */
    public static function service(?array $env = null): Service
    {
        return Service::fromEnvironment($env ?? self::environment(), self::currencies(), logger: new Logger());
    }

    public static function table(): string
    {
        return DB_TABLE_PREFIX . PaymentsSchema::DEFAULT_TABLE;
    }

    public static function metaTable(): string
    {
        return DB_TABLE_PREFIX . PaymentsSchema::DEFAULT_META_TABLE;
    }

    public static function connection(): MysqliConnection
    {
        return self::$connection ??= MysqliConnection::open(DB_SERVER, DB_USERNAME, DB_PASSWORD, DB_DATABASE);
    }

    public static function repository(): SqlPaymentRepository
    {
        $repository = new SqlPaymentRepository(self::connection(), null, self::table(), self::metaTable());
        if ($repository->meta()->storedSchemaVersion() !== PaymentsSchema::SCHEMA_VERSION) {
            throw new \RuntimeException('The OpenReceive tables are missing. Make them: php ext/openreceive/cli.php install');
        }
        return $repository;
    }

    /**
     * Creates the engine's two tables in LiteCart's database. Each statement
     * is CREATE TABLE IF NOT EXISTS or an insert that keeps an existing row,
     * so this is safe to repeat. They are always InnoDB, since the settlement
     * transaction needs it and LiteCart's servers may default to MyISAM, and
     * always utf8mb4, whatever the shop's own tables use.
     */
    public static function migrate(): void
    {
        foreach (PaymentsSchema::statements('mysql', self::table(), self::metaTable()) as $statement) {
            self::connection()->execute(str_starts_with($statement, 'CREATE TABLE') ? $statement . ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4' : $statement);
        }
    }

    /**
     * Everything the payment module needs around it: the tables, the order
     * status and the job. LiteCart calls it once, when the module is first
     * saved; `cli.php install` repeats it after an update.
     */
    public static function setUp(): void
    {
        self::migrate();
        self::ensureAwaitingStatus();
        $job = new \ent_module(self::JOB);
        if (empty($job->data['id'])) {
            $job->save();
        }
    }

    /** Takes back what setUp and the settings added. The payments and the order status stay: orders refer to them. */
    public static function tearDown(): void
    {
        self::migrate();
        self::forgetCodes();
        (new \ent_module(self::JOB))->delete();
    }

    public static function engine(): Engine
    {
        return self::$engine ??= new Engine(
            new Host(),
            self::repository(),
            self::service(),
            clientIp: static fn (): ?string => PHP_SAPI === 'cli' ? '127.0.0.1' : (string) ($_SERVER['REMOTE_ADDR'] ?? ''),
            logger: new Logger(),
            prefix: self::ENGINE_PREFIX,
        );
    }

    /**
     * One gated reconcile pass, then completes any order whose payment
     * settled but did not reach it. Before a wallet code is saved there is
     * nothing to scan.
     */
    public static function reconcile(): void
    {
        Completion::repair();
        if (self::environment()['NWC_URI'] !== '') {
            self::engine()->maybeReconcile();
            Completion::repair();
        }
        self::setMeta(PassStatus::SETTING, (string) time());
    }

    /** The id of the order status an unpaid order waits in, or 0 while there is none. */
    public static function awaitingStatus(): int
    {
        $id = (int) self::meta(self::AWAITING_KEY);
        return $id > 0 && self::statusExists($id) ? $id : 0;
    }

    /**
     * The module's own order status: no sale, no stock taken, no email, like
     * LiteCart's own "Awaiting payment", which a shop may rename or use for
     * something else. Kept on uninstall, since orders refer to it.
     */
    public static function ensureAwaitingStatus(): int
    {
        $id = self::awaitingStatus();
        if ($id > 0) {
            return $id;
        }
        $status = new \ent_order_status();
        foreach (array_keys(\language::$languages) as $language) {
            $status->data['name'][$language] = self::AWAITING_NAME;
        }
        $status->data = ['state' => 'on_hold', 'icon' => 'fa-clock-o', 'color' => '#f7931a', 'is_sale' => 0, 'is_archived' => 0, 'is_trackable' => 0, 'stock_action' => 'none', 'notify' => 0, 'priority' => 0] + $status->data;
        $status->save();
        $id = (int) $status->data['id'];
        if ($id < 1) {
            throw new \RuntimeException('LiteCart did not save the "' . self::AWAITING_NAME . '" order status.');
        }
        self::setMeta(self::AWAITING_KEY, (string) $id);
        return $id;
    }

    /**
     * The status a paid order moves to: the one chosen in the settings, or
     * else the first that counts as a sale and means the order is being
     * worked on, which is LiteCart's own "Processing" in a new shop.
     */
    public static function paidStatus(): int
    {
        $chosen = (int) (self::settings()['order_status_id'] ?? 0);
        if ($chosen > 0 && $chosen !== (int) self::meta(self::AWAITING_KEY) && self::statusExists($chosen)) {
            return $chosen;
        }
        $row = self::connection()->query('SELECT id FROM `' . DB_TABLE_PREFIX . "order_statuses` WHERE is_sale = 1 ORDER BY state <> 'processing', priority, id LIMIT 1")[0] ?? null;
        if ($row === null) {
            throw new \RuntimeException('No order status counts as a sale. Choose the paid status in the OpenReceive settings.');
        }
        return (int) $row['id'];
    }

    /** An order status's name in the store's own language. */
    public static function statusName(int $id): string
    {
        $row = self::connection()->query('SELECT name FROM `' . DB_TABLE_PREFIX . 'order_statuses_info` WHERE order_status_id = ? ORDER BY language_code <> ? LIMIT 1', [$id, (string) \settings::get('store_language_code')])[0] ?? null;
        return (string) ($row['name'] ?? '');
    }

    private static function statusExists(int $id): bool
    {
        return self::connection()->query('SELECT id FROM `' . DB_TABLE_PREFIX . 'order_statuses` WHERE id = ?', [$id]) !== [];
    }

    /** Whether a payment for this order settled, whatever its status says. */
    public static function settled(int $orderId): bool
    {
        return self::connection()->query('SELECT id FROM ' . self::table() . ' WHERE reference = ? AND status = ? LIMIT 1', [(string) $orderId, 'settled']) !== [];
    }

    /**
     * What an order's page brings back of its earlier attempts: the one the
     * checkout of an order still waiting for its payment resumes, and the
     * swaps that may still owe the customer a refund, newest first, without
     * the resumed one. Nothing when the attempts cannot be read: the checkout
     * shows that error itself.
     *
     * @return array{resume: array{payment_hash: string, rail: 'swap'|'lightning'}|null, refunds: list<string>}
     */
    public static function returnAttempts(int $orderId, bool $waiting, ?PaymentRepository $repository = null): array
    {
        try {
            $repository ??= self::repository();
            $resume = $waiting ? ReturnAttempts::resumableAttempt($repository, (string) $orderId) : null;
            return ['resume' => $resume, 'refunds' => ReturnAttempts::refundableSwapAttempts($repository, (string) $orderId, $resume['payment_hash'] ?? null)];
        } catch (\Throwable) {
            return ['resume' => null, 'refunds' => []];
        }
    }

    /**
     * The checkout for an unpaid order, on a page that already compared the
     * order's secret public key. Its own requests carry the same key. It
     * opens on the attempt the customer left, and above it is the refund
     * screen of each earlier swap that may still owe them one.
     *
     * @param array{resume: array{payment_hash: string, rail: string}|null, refunds: list<string>} $attempts from returnAttempts
     */
    public static function checkoutHtml(int $orderId, string $publicKey, array $attempts = ['resume' => null, 'refunds' => []]): string
    {
        $e = static fn (string $value): string => htmlspecialchars($value, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
        $asset = static fn (string $file): string => WS_DIR_APP . 'ext/openreceive/assets/' . $file . '?v=' . self::VERSION;
        $paidPage = (string) \document::ilink('order_success', ['order_id' => $orderId, 'public_key' => $publicKey]);
        $resume = $attempts['resume'] === null ? '' : ' resume-payment-hash="' . $e($attempts['resume']['payment_hash']) . '" resume-payment-rail="' . $e($attempts['resume']['rail']) . '"';
        $refunds = self::refundElements($orderId, $publicKey, $attempts['refunds']);

        return <<<HTML
            <link rel="stylesheet" href="{$e($asset('openreceive-checkout.css'))}">
            {$refunds}
            <openreceive-checkout reference="{$orderId}" prefix="{$e(self::apiPrefix($orderId, $publicKey))}"{$resume} resumable="true" data-paid-page="{$e($paidPage)}"></openreceive-checkout>
            <script type="module" src="{$e($asset('openreceive-checkout.js'))}"></script>
            <script>
              document.addEventListener("openreceive-settled", function (event) {
                if (event.target.hasAttribute("refund-only")) { return; }
                var page = event.target.getAttribute("data-paid-page");
                window.setTimeout(function () { window.location.replace(page); }, 2000);
              }, true);
            </script>
            HTML;
    }

    /**
     * For an order that can no longer be paid, on a page that already
     * compared the order's secret public key: the refund screen of each of
     * its swaps that may still owe the customer a refund, with the checkout's
     * files, and nothing around them. Each screen asks the swap provider and
     * stays off the page unless that swap has a refund to give. '' when the
     * order has no such swap.
     *
     * @param list<string> $hashes payment hashes, from returnAttempts
     */
    public static function refundScreensHtml(int $orderId, string $publicKey, array $hashes): string
    {
        if ($hashes === []) {
            return '';
        }
        $e = static fn (string $value): string => htmlspecialchars($value, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
        $asset = static fn (string $file): string => WS_DIR_APP . 'ext/openreceive/assets/' . $file . '?v=' . self::VERSION;
        $refunds = self::refundElements($orderId, $publicKey, $hashes);

        return <<<HTML
            <link rel="stylesheet" href="{$e($asset('openreceive-checkout.css'))}">
            {$refunds}
            <script type="module" src="{$e($asset('openreceive-checkout.js'))}"></script>
            HTML;
    }

    /**
     * LiteCart's own order page (order_success), for an order that is no
     * longer waiting: the same refund screens, when the address the page was
     * opened with carries the order's secret public key.
     */
    public static function orderPageRefundScreens(int $orderId, string $publicKey, mixed $sentKey, ?PaymentRepository $repository = null): string
    {
        if ($publicKey === '' || !is_string($sentKey) || !hash_equals($publicKey, $sentKey)) {
            return '';
        }
        return self::refundScreensHtml($orderId, $publicKey, self::returnAttempts($orderId, false, $repository)['refunds']);
    }

    /**
     * One refund screen per swap and nothing around it. `resumable` tells the
     * screen that this page brings it back, so it asks the customer to keep
     * the page's address, not to keep the tab open: the payment page and
     * LiteCart's order page both open again by the order's id and key.
     *
     * @param list<string> $hashes
     */
    private static function refundElements(int $orderId, string $publicKey, array $hashes): string
    {
        $e = static fn (string $value): string => htmlspecialchars($value, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
        $prefix = $e(self::apiPrefix($orderId, $publicKey));
        $html = '';
        foreach ($hashes as $hash) {
            $html .= '<openreceive-checkout refund-only reference="' . $orderId . '" prefix="' . $prefix . '" resume-payment-hash="' . $e($hash) . '" resumable="true"></openreceive-checkout>';
        }
        return $html;
    }

    /**
     * Where the checkout sends its requests, as a path on the shop's own
     * origin: the checkout appends each route (`/checkouts`, …) to it. A
     * query parameter carries the route, so no web server setting is needed.
     */
    private static function apiPrefix(int $orderId, string $publicKey): string
    {
        $url = (string) \document::ilink('ajax/openreceive_callback', ['order_id' => $orderId, 'public_key' => $publicKey]);
        $parts = parse_url($url);
        return ($parts['path'] ?? '/') . '?' . ($parts['query'] ?? '') . '&path=';
    }

    /** The page where an order is paid. Its link works in any browser, as LiteCart's own order links do. */
    public static function payUrl(int $orderId, string $publicKey): string
    {
        return (string) \document::ilink('openreceive', ['order_id' => $orderId, 'public_key' => $publicKey]);
    }

    /** An error's message with every saved code removed, safe for a log line or a terminal. */
    public static function errorMessage(\Throwable $error): string
    {
        $message = $error->getMessage();
        try {
            foreach (self::codes() as $code) {
                if (strlen($code) > 4) {
                    $message = str_replace($code, '[REDACTED]', $message);
                }
            }
        } catch (\Throwable) {
            // A database or decryption failure has no code in its text.
        }
        return Errors::redactErrorText($message);
    }
}
