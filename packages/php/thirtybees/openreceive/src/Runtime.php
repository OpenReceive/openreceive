<?php

declare(strict_types=1);

namespace OpenReceiveThirtyBees;

use OpenReceive\Nwc\Errors;
use OpenReceive\Rates\Rates;
use OpenReceive\Server\Engine;
use OpenReceive\Server\ReturnAttempts;
use OpenReceive\Server\Service;
use OpenReceive\Storage\PaymentsSchema;
use OpenReceive\Storage\PdoConnection;
use OpenReceive\Storage\SqlPaymentRepository;
use OpenReceive\Swap\LscUri;
use Thirtybees\Core\WorkQueue\ScheduledTask;

/**
 * Everything the module wires into thirty bees: the codes in its encrypted
 * configuration, the order state an unpaid order waits in, the engine's
 * tables in thirty bees' database, the checkout HTML and the engine itself.
 */
final class Runtime
{
    public const VERSION = '0.6.21';

    /** The module's name: its folder is modules/openreceive. */
    public const MODULE = 'openreceive';

    /** Settings that hold a code, and the engine's names for them. */
    public const SECRET_KEYS = ['nwc_uri' => 'NWC_URI', 'lsc_uri_primary' => 'LSC_URI_PRIMARY'];

    /** Where thirty bees' configuration keeps each code, encrypted (Codes). */
    public const CODE_SETTINGS = ['nwc_uri' => 'OPENRECEIVE_NWC_URI', 'lsc_uri_primary' => 'OPENRECEIVE_LSC_URI_PRIMARY'];

    /** The payment option's name at checkout, on the order and on its invoice. */
    public const NAME_SETTING = 'OPENRECEIVE_NAME';

    /** The id of the order state an order waits in until its payment settles. */
    public const AWAITING_SETTING = 'OPENRECEIVE_OS_AWAITING';

    public const DEFAULT_NAME = 'Bitcoin Lightning';

    public const SWAP_NAME = 'Bitcoin & stablecoins';

    public const AWAITING_NAME = 'Awaiting Bitcoin payment';

    /** The orders this browser may pay, after thirty bees showed it their page. */
    public const COOKIE_GRANTS = 'openreceive_orders';

    /** The token the checkout sends back with each write, kept in the shop's encrypted cookie. */
    public const COOKIE_CSRF = 'openreceive_csrf';

    /** The path the engine sees its routes under; the browser reaches them through the api front controller. */
    public const ENGINE_PREFIX = '/openreceive';

    private static ?Engine $engine = null;

    /** @return array<string, string> setting name => code, decrypted; '' when unset */
    public static function codes(): array
    {
        $codes = [];
        foreach (self::savedCodes() as $key => $code) {
            if ($code === null) {
                throw new \RuntimeException('The saved ' . self::SECRET_KEYS[$key] . ' cannot be decrypted with this shop\'s key. Save the code again.');
            }
            $codes[$key] = $code;
        }
        return $codes;
    }

    /**
     * The saved codes as far as they can be read: '' for one that is unset,
     * null for one this shop's key cannot decrypt (the key changed, or the
     * database came from another install).
     *
     * @return array<string, ?string> setting name => code
     */
    public static function savedCodes(): array
    {
        $codes = [];
        foreach (self::CODE_SETTINGS as $key => $setting) {
            $stored = (string) \Configuration::getGlobalValue($setting);
            if ($stored === '') {
                $codes[$key] = '';
                continue;
            }
            $plain = Codes::open($stored, self::shopSecret());
            $codes[$key] = $plain === null ? null : trim($plain);
        }
        return $codes;
    }

    /**
     * The codes a save was given: trimmed, without the blank ones (a blank
     * code keeps the saved one). A swap provider code that is not a
     * lightning+swapconnect:// code is refused here, before anything is
     * saved: the engine does not start on one, and that would take the
     * Lightning checkout down with the swaps.
     *
     * @param array<string, string> $codes setting name => code
     * @return array<string, string>
     */
    public static function givenCodes(array $codes): array
    {
        $codes = array_filter(
            array_map(static fn (string $code): string => trim($code), array_intersect_key($codes, self::SECRET_KEYS)),
            static fn (string $code): bool => $code !== '',
        );
        if (isset($codes['lsc_uri_primary'])) {
            try {
                LscUri::parse($codes['lsc_uri_primary']);
            } catch (\InvalidArgumentException $error) {
                throw new \InvalidArgumentException(self::SECRET_KEYS['lsc_uri_primary'] . ' is not a swap provider code: ' . $error->getMessage(), 0, $error);
            }
        }
        return $codes;
    }

    /**
     * The environment a new wallet code's receive-only check runs in: the
     * codes as they will be after this save. A saved code that can no longer
     * be decrypted is left out, since saving the codes again is the way out
     * of that and must not be what it stops.
     *
     * @param array<string, string> $given setting name => code being saved (givenCodes)
     * @param array<string, ?string> $saved setting name => saved code (savedCodes)
     * @param array<string, mixed> $env the process environment
     * @return array<string, mixed>
     */
    public static function checkEnvironment(array $given, array $saved, array $env): array
    {
        foreach (self::SECRET_KEYS as $key => $name) {
            $env[$name] = $given[$key] ?? $saved[$key] ?? '';
        }
        unset($env['LSC_URI_BACKUP']);
        return $env;
    }

    /**
     * Saves the codes (one or both) and returns the payment option's name. A
     * wallet code is saved only after the wallet answered as receive-only.
     * The command line and the settings page both come here.
     *
     * @param array<string, string> $codes setting name => code; a blank code keeps the saved one
     */
    public static function saveCodes(array $codes, ?string $name = null): string
    {
        $codes = self::givenCodes($codes);
        self::migrate();
        self::ensureAwaitingState();
        self::scheduleReconcile(true);
        if (isset($codes['nwc_uri'])) {
            Service::fromEnvironment(self::checkEnvironment($codes, self::savedCodes(), Service::processEnvironment()), self::currencies(), walletInfoCacheSeconds: 0);
        }
        foreach ($codes as $key => $code) {
            \Configuration::updateGlobalValue(self::CODE_SETTINGS[$key], Codes::seal($code, self::shopSecret()));
        }
        $name = $name === null ? '' : trim($name);
        if ($name === '' && isset($codes['lsc_uri_primary']) && self::paymentName() === self::DEFAULT_NAME) {
            $name = self::SWAP_NAME;
        }
        if ($name !== '') {
            \Configuration::updateGlobalValue(self::NAME_SETTING, $name);
        }
        self::$engine = null;
        return self::paymentName();
    }

    /** Forgets both codes: uninstalling the module removes them. */
    public static function forgetCodes(): void
    {
        foreach (self::CODE_SETTINGS as $setting) {
            \Configuration::deleteByName($setting);
        }
        self::$engine = null;
    }

    /** The key the codes are encrypted under: the shop's own secret, which thirty bees makes at install. */
    private static function shopSecret(): string
    {
        return defined('_COOKIE_KEY_') ? (string) _COOKIE_KEY_ : '';
    }

    /** Unix seconds of the last finished reconcile pass; 0 for never. */
    public static function lastPass(): int
    {
        return (int) \Configuration::getGlobalValue(PassStatus::SETTING);
    }

    /** The module's command-line script, as a cron line names it. */
    public static function cliPath(): string
    {
        return _PS_MODULE_DIR_ . self::MODULE . '/cli.php';
    }

    public static function paymentName(): string
    {
        $name = trim((string) \Configuration::getGlobalValue(self::NAME_SETTING));
        return $name === '' ? self::DEFAULT_NAME : $name;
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
     * optional knobs, with the codes only from the module's settings.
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

    /** @return list<string> The shop's active currencies the price feeds quote, the default first. */
    public static function currencies(): array
    {
        return self::currencyCodes(self::currencyRows(), (int) \Configuration::get('PS_CURRENCY_DEFAULT'));
    }

    /** @return list<string> The shop's active currencies the price feeds never quote: OpenReceive is hidden in these. */
    public static function unquotedCurrencies(): array
    {
        return array_values(array_filter(self::storeCurrencyCodes(self::currencyRows(), 0), static fn (string $code): bool => !self::quoted($code)));
    }

    /**
     * The ISO codes of currency rows the price feeds quote, the default first;
     * USD when there are none.
     *
     * @param array<array-key, mixed> $rows rows of id_currency and iso_code
     * @return list<string>
     */
    public static function currencyCodes(array $rows, int $default): array
    {
        $codes = array_values(array_filter(self::storeCurrencyCodes($rows, $default), self::quoted(...)));
        return $codes === [] ? ['USD'] : $codes;
    }

    /**
     * Whether the price feeds quote BTC in this currency. A fixed list, so
     * checkout can ask without a network call or an engine.
     */
    public static function quoted(string $code): bool
    {
        return in_array(strtolower(trim($code)), explode(',', Rates::PRICE_FEED_VS_CURRENCIES), true);
    }

    /**
     * @param array<array-key, mixed> $rows rows of id_currency and iso_code
     * @return list<string> every row's ISO code once, the default first
     */
    private static function storeCurrencyCodes(array $rows, int $default): array
    {
        $codes = [];
        foreach ($rows as $row) {
            $code = strtoupper((string) $row['iso_code']);
            (int) $row['id_currency'] === $default ? array_unshift($codes, $code) : $codes[] = $code;
        }
        return array_values(array_unique($codes));
    }

    /** @return array<array-key, mixed> */
    private static function currencyRows(): array
    {
        $rows = \Db::getInstance()->executeS('SELECT id_currency, iso_code FROM `' . _DB_PREFIX_ . 'currency` WHERE active = 1 AND deleted = 0 ORDER BY id_currency');
        return is_array($rows) ? $rows : [];
    }

    /** @param array<string, mixed>|null $env */
    public static function service(?array $env = null): Service
    {
        return Service::fromEnvironment($env ?? self::environment(), self::currencies(), logger: new Logger());
    }

    public static function table(): string
    {
        return _DB_PREFIX_ . PaymentsSchema::DEFAULT_TABLE;
    }

    public static function metaTable(): string
    {
        return _DB_PREFIX_ . PaymentsSchema::DEFAULT_META_TABLE;
    }

    /**
     * Runs work that touches the engine's tables. Every way into the module
     * goes through here, because the engine needs the shop's database link to
     * throw on an error and the rest of thirty bees needs it not to (see
     * ErrorMode). Nested calls are fine.
     *
     * @template T
     * @param callable(): T $work
     * @return T
     */
    public static function engineWork(callable $work): mixed
    {
        return ErrorMode::throwing(self::link(), $work);
    }

    /**
     * Runs thirty bees' own work (an order's move to another state, with its
     * emails and the other modules' hooks) from inside engineWork, in the
     * error mode the shop's code expects.
     *
     * @template T
     * @param callable(): T $work
     * @return T
     */
    public static function shopWork(callable $work): mixed
    {
        return ErrorMode::silent(self::link(), $work);
    }

    /**
     * thirty bees' own database connection, for use inside engineWork. The
     * settlement transaction runs on it, so thirty bees' writes inside onPaid
     * (the order's payment) commit with the payment row, or roll back with it.
     */
    public static function connection(): PdoConnection
    {
        return new PdoConnection(self::link());
    }

    private static function link(): \PDO
    {
        $link = \Db::getInstance()->getLink();
        if (!$link instanceof \PDO) {
            throw new \RuntimeException('thirty bees\' database connection is not PDO.');
        }
        return $link;
    }

    public static function repository(): SqlPaymentRepository
    {
        $repository = new SqlPaymentRepository(self::connection(), null, self::table(), self::metaTable());
        if ($repository->meta()->storedSchemaVersion() !== PaymentsSchema::SCHEMA_VERSION) {
            throw new \RuntimeException('The OpenReceive tables are missing. Save the wallet code again on the module\'s Configure page, or run php modules/openreceive/cli.php configure.');
        }
        return $repository;
    }

    /**
     * Creates the engine's two tables in thirty bees' database. Each statement
     * is CREATE TABLE IF NOT EXISTS or an insert that keeps an existing row, so
     * this is safe to repeat.
     */
    public static function migrate(): void
    {
        self::engineWork(static function (): void {
            $connection = self::connection();
            foreach (PaymentsSchema::statements('mysql', self::table(), self::metaTable()) as $statement) {
                // InnoDB always: the settlement transaction needs it, and _MYSQL_ENGINE_ can name another.
                $connection->execute(str_starts_with($statement, 'CREATE TABLE') ? $statement . ' ENGINE=InnoDB' : $statement);
            }
        });
    }

    public static function engine(): Engine
    {
        return self::$engine ??= new Engine(
            new Host(),
            self::repository(),
            self::service(),
            clientIp: static fn (): ?string => PHP_SAPI === 'cli' ? '127.0.0.1' : (string) \Tools::getRemoteAddr(),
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
        self::engineWork(static function (): void {
            Completion::repair();
            if (self::environment()['NWC_URI'] !== '') {
                self::engine()->maybeReconcile();
                Completion::repair();
            }
        });
        \Configuration::updateGlobalValue(PassStatus::SETTING, (string) time());
    }

    /**
     * Has thirty bees' scheduler run the reconcile pass every five minutes.
     * The scheduler itself runs when somebody opens a page of the shop, at
     * most every ten minutes unless the merchant sets it lower. Pass false
     * while the module is disabled: its class cannot be loaded then.
     */
    public static function scheduleReconcile(bool $active): void
    {
        $task = ScheduledTask::getTasksForCallable(ReconcileTask::class)[0] ?? null;
        if ($task === null) {
            $task = new ScheduledTask();
            $task->frequency = '*/5 * * * *';
            $task->name = 'OpenReceive reconcile';
            $task->description = 'Records OpenReceive payments whose customer left the page before they settled';
            $task->task = ReconcileTask::class;
            $task->active = true;
            $saved = $task->save();
        }
        // Not through the object: saving one, thirty bees turns `active` off back into its default, on.
        $saved = ($saved ?? true) && \Db::getInstance()->update('scheduled_task', ['active' => (int) $active], 'id_scheduled_task = ' . (int) $task->id);
        if (!$saved) {
            throw new \RuntimeException('thirty bees did not save the scheduled task "OpenReceive reconcile".');
        }
    }

    /** Whether the scheduler has the reconcile pass, and it is on. */
    public static function reconcileScheduled(): bool
    {
        foreach (ScheduledTask::getTasksForCallable(ReconcileTask::class) as $task) {
            if ($task->active) {
                return true;
            }
        }
        return false;
    }

    public static function reconcileTaskExists(): bool
    {
        return (bool) ScheduledTask::getTasksForCallable(ReconcileTask::class);
    }

    public static function unscheduleReconcile(): void
    {
        foreach (ScheduledTask::getTasksForCallable(ReconcileTask::class) as $task) {
            $task->delete();
        }
    }

    /** The id of the order state an unpaid order waits in, or 0 before the module made it. */
    public static function awaitingState(): int
    {
        return (int) \Configuration::getGlobalValue(self::AWAITING_SETTING);
    }

    /**
     * The states an order of this module waits for its payment in: the
     * module's own, and thirty bees' "On backorder (not paid)", which
     * validateOrder moves an order to right away when a product is out of
     * stock and the shop still sells it.
     *
     * @return list<int>
     */
    public static function payableStates(): array
    {
        return array_values(array_unique(array_filter([self::awaitingState(), (int) \Configuration::get('PS_OS_OUTOFSTOCK_UNPAID')])));
    }

    /**
     * The module's own order state: not paid, not logable, no email, so the
     * order counts as a sale only once thirty bees' own "Payment accepted"
     * replaces it. Kept on uninstall, since orders refer to it.
     */
    public static function ensureAwaitingState(): int
    {
        $id = self::awaitingState();
        if ($id > 0 && \Validate::isLoadedObject(new \OrderState($id))) {
            return $id;
        }
        $state = new \OrderState();
        $state->name = [];
        foreach (\Language::getLanguages(false) as $language) {
            $state->name[(int) $language['id_lang']] = self::AWAITING_NAME;
        }
        $state->module_name = self::MODULE;
        $state->color = '#F7931A';
        $state->send_email = false;
        $state->invoice = false;
        $state->logable = false;
        $state->paid = false;
        $state->shipped = false;
        $state->delivery = false;
        $state->hidden = false;
        $state->unremovable = true;
        if (!$state->add()) {
            throw new \RuntimeException('thirty bees did not save the "' . self::AWAITING_NAME . '" order state.');
        }
        \Configuration::updateGlobalValue(self::AWAITING_SETTING, (int) $state->id);
        // The order's history in the back office shows each state's small icon.
        @copy(dirname(__DIR__) . '/views/img/order-state.gif', _PS_ORDER_STATE_IMG_DIR_ . (int) $state->id . '.gif');
        return (int) $state->id;
    }

    /**
     * The checkout for an unpaid order, on a page where thirty bees already
     * checked that this visitor may see the order: its order confirmation
     * (the customer who placed it), the signed-in customer's order page, or
     * guest tracking (the order reference and email). That permission is kept
     * in thirty bees' encrypted cookie for the checkout's own requests, with
     * a token the checkout sends back on every write.
     *
     * Once paid, the browser opens $paidPage, or loads the same page again
     * when it is ''. A guest always goes to guest tracking: thirty bees signs
     * a guest out once it has shown the order confirmation.
     *
     * The module script is added by an inline one: the customer's order
     * history loads an order's page with jQuery, which runs inline scripts
     * but not module scripts.
     *
     * With $attempts (returnAttempts) the checkout opens on the attempt the
     * customer left, and above it is the refund screen of each earlier swap
     * that may still owe them one. Guest tracking passes none.
     *
     * @param array{resume: array{payment_hash: string, rail: string}|null, refunds: list<string>} $attempts
     */
    public static function checkoutHtml(\Order $order, string $moduleUri, string $paidPage = '', array $attempts = ['resume' => null, 'refunds' => []]): string
    {
        $token = self::grant($order);

        $e = static fn (string $value): string => htmlspecialchars($value, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
        $asset = static fn (string $file): string => rtrim($moduleUri, '/') . '/views/assets/' . $file . '?v=' . self::VERSION;
        $script = self::pageScript($asset('openreceive-checkout.js'));
        $customer = new \Customer((int) $order->id_customer);
        if ($customer->is_guest) {
            $paidPage = self::guestTrackingUrl($order, $customer);
        }
        $resume = $attempts['resume'] === null ? '' : ' resume-payment-hash="' . $e($attempts['resume']['payment_hash']) . '" resume-payment-rail="' . $e($attempts['resume']['rail']) . '"';
        $refunds = self::refundElements($order, $attempts['refunds']);

        return <<<HTML
            <meta name="csrf-token" content="{$e($token)}">
            <link rel="stylesheet" href="{$e($asset('openreceive-checkout.css'))}">
            {$refunds}
            <openreceive-checkout reference="{$e((string) $order->id)}" prefix="{$e(self::apiPrefix())}"{$resume} resumable="true" data-paid-page="{$e($paidPage)}"></openreceive-checkout>
            <script>{$script}</script>
            HTML;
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
    public static function returnAttempts(int $orderId, bool $payable): array
    {
        try {
            return self::engineWork(static function () use ($orderId, $payable): array {
                $repository = self::repository();
                $resume = $payable ? ReturnAttempts::resumableAttempt($repository, (string) $orderId) : null;
                return ['resume' => $resume, 'refunds' => ReturnAttempts::refundableSwapAttempts($repository, (string) $orderId, $resume['payment_hash'] ?? null)];
            });
        } catch (\Throwable) {
            return ['resume' => null, 'refunds' => []];
        }
    }

    /**
     * For an order that can no longer be paid: the refund screen of each of
     * its swaps that may still owe the customer a refund, with the cookie's
     * permission, the token and the checkout's files. '' when the order has
     * no such swap, and then nothing is granted either.
     *
     * A refund goes to an address the visitor types, so this is only for the
     * order confirmation (thirty bees shows it to the customer who placed the
     * order, with its secure key) and the order's page of its signed-in
     * customer: never for guest tracking, which an order reference and an
     * email open.
     *
     * @param list<string> $hashes payment hashes, from returnAttempts
     */
    public static function refundScreensHtml(\Order $order, string $moduleUri, array $hashes): string
    {
        if ($hashes === []) {
            return '';
        }
        $token = self::grant($order);
        $e = static fn (string $value): string => htmlspecialchars($value, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
        $asset = static fn (string $file): string => rtrim($moduleUri, '/') . '/views/assets/' . $file . '?v=' . self::VERSION;
        $script = self::pageScript($asset('openreceive-checkout.js'));
        $refunds = self::refundElements($order, $hashes);

        return <<<HTML
            <meta name="csrf-token" content="{$e($token)}">
            <link rel="stylesheet" href="{$e($asset('openreceive-checkout.css'))}">
            {$refunds}
            <script>{$script}</script>
            HTML;
    }

    /**
     * Lets this browser use the checkout's routes for the order, in thirty
     * bees' encrypted cookie, and returns the token the checkout sends back
     * on every write.
     */
    private static function grant(\Order $order): string
    {
        $cookie = \Context::getContext()->cookie;
        $cookie->{self::COOKIE_GRANTS} = Grants::add((string) $cookie->{self::COOKIE_GRANTS}, (int) $order->id);
        $token = (string) $cookie->{self::COOKIE_CSRF};
        if (!preg_match('/\A[0-9a-f]{64}\z/', $token)) {
            $token = bin2hex(random_bytes(32));
            $cookie->{self::COOKIE_CSRF} = $token;
        }
        return $token;
    }

    /**
     * One refund screen per swap and nothing around it: each asks the swap
     * provider, and stays off the page unless that swap has a refund to give.
     * `resumable` tells the screen that this page brings it back, so it asks
     * the customer to keep the page's address, not to keep the tab open.
     *
     * @param list<string> $hashes
     */
    private static function refundElements(\Order $order, array $hashes): string
    {
        $e = static fn (string $value): string => htmlspecialchars($value, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
        $html = '';
        foreach ($hashes as $hash) {
            $html .= '<openreceive-checkout refund-only reference="' . $e((string) $order->id) . '" prefix="' . $e(self::apiPrefix()) . '" resume-payment-hash="' . $e($hash) . '" resumable="true"></openreceive-checkout>';
        }
        return $html;
    }

    /**
     * Loads the checkout's script once per page, and once the checkout
     * reports the payment settled, shows "Payment received" for two seconds
     * and then the order's paid page from its top: the browser would otherwise put
     * the new page where the checkout was, in the middle of other content.
     * The event does not bubble; a capturing listener still sees it. A
     * refund screen of an earlier swap is not the order's payment.
     *
     * Written without comments or line ends that matter: thirty bees can
     * minify a page's HTML and move its inline scripts.
     */
    private static function pageScript(string $source): string
    {
        $source = json_encode($source, JSON_HEX_TAG | JSON_HEX_AMP | JSON_HEX_APOS | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
        return '(function () {'
            . 'if (window.openreceiveCheckoutPage) { return; }'
            . 'window.openreceiveCheckoutPage = true;'
            . 'var script = document.createElement("script");'
            . 'script.type = "module";'
            . "script.src = {$source};"
            . 'document.head.appendChild(script);'
            . 'document.addEventListener("openreceive-settled", function (event) {'
            . 'if (event.target.hasAttribute("refund-only")) { return; }'
            . 'var page = event.target.getAttribute("data-paid-page");'
            . 'window.setTimeout(function () {'
            . 'if ("scrollRestoration" in window.history) { window.history.scrollRestoration = "manual"; }'
            . 'window.scrollTo(0, 0);'
            . 'if (page) { window.location.replace(page); } else { window.location.reload(); }'
            . '}, 2000);'
            . '}, true);'
            . '})();';
    }

    /** The page that shows a guest's order to any browser with its reference and email address. */
    public static function guestTrackingUrl(\Order $order, \Customer $customer): string
    {
        return \Context::getContext()->link->getPageLink('guest-tracking', true, (int) $order->id_lang, [
            'id_order' => (string) $order->reference,
            'email' => (string) $customer->email,
            'submitGuestTracking' => 1,
        ]);
    }

    /**
     * The api front controller's address, as a path on the shop's own origin
     * with the route in its `path` parameter: the checkout appends each route
     * (`/checkouts`, `/payments/check`, …) to it. That works with and without
     * thirty bees' friendly URLs.
     */
    public static function apiPrefix(): string
    {
        $url = \Context::getContext()->link->getModuleLink(self::MODULE, 'api', [], true);
        $parts = parse_url($url);
        $prefix = ($parts['path'] ?? '/') . (isset($parts['query']) ? '?' . $parts['query'] . '&' : '?');
        return $prefix . 'path=';
    }

    /**
     * The command line has no visitor: give thirty bees' context the default
     * shop, language, currency and country, which order state changes and
     * their emails read.
     */
    public static function cliContext(): void
    {
        $context = \Context::getContext();
        if (!isset($context->shop) || !\Validate::isLoadedObject($context->shop)) {
            $context->shop = new \Shop((int) \Configuration::get('PS_SHOP_DEFAULT'));
        }
        \Shop::setContext(\Shop::CONTEXT_SHOP, (int) $context->shop->id);
        if (!isset($context->language) || !\Validate::isLoadedObject($context->language)) {
            $context->language = new \Language((int) \Configuration::get('PS_LANG_DEFAULT'));
        }
        if (!isset($context->currency) || !\Validate::isLoadedObject($context->currency)) {
            $context->currency = \Currency::getDefaultCurrency();
        }
        if (!isset($context->country) || !\Validate::isLoadedObject($context->country)) {
            $context->country = new \Country((int) \Configuration::get('PS_COUNTRY_DEFAULT'));
        }
        if (!isset($context->link)) {
            $context->link = new \Link();
        }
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
