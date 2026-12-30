<?php
declare(strict_types=1);

// Run by CancelledOrderSettlementTest in a process of its own, because the
// wpdb stand-in the other tests share answers no GET_LOCK. Real Engine, real
// repository and the real StoreHost / OrderHost / EddOrderHost, over SQLite
// with the fake wallet; WooCommerce and Easy Digital Downloads are stand-ins
// holding exactly what those classes read. Prints one JSON object.

namespace {
    define('ABSPATH', __DIR__ . '/');

    final class wpdb
    {
        public string $prefix = 'wp_';
        public string $last_error = '';
        public int $insert_id = 0;
        public function suppress_errors(bool $suppress = true): bool { return false; }
        public function prepare(string $format, mixed $value): string { return "'" . addslashes((string) $value) . "'"; }
        public function query(string $sql): int { return 1; }
        /** Set by a scenario that needs Plugin::repository() to find the plugin's tables. */
        public static bool $schema = false;
        /** Set by a scenario whose pages read an order's attempts: the shop's own table. */
        public static ?\PDO $payments = null;
        public function get_results(string $sql, string $output): array
        {
            if (self::$schema && str_contains($sql, 'openreceive_meta')) { return [['value' => '1']]; }
            if (self::$payments !== null && str_starts_with($sql, 'SELECT * FROM wp_openreceive_payments WHERE reference = ')) {
                return self::$payments->query($sql)->fetchAll(\PDO::FETCH_ASSOC);
            }
            if (str_contains($sql, 'GET_LOCK')) { return [['acquired' => 1]]; }
            if (str_contains($sql, 'RELEASE_LOCK')) { return [['released' => 1]]; }
            if (str_contains($sql, 'edd_ordermeta')) {
                $ids = [];
                foreach (Store::$edd as $id => $order) {
                    if ((Store::$eddMeta[$id]['_openreceive_completion_pending'] ?? null) !== 'yes') { continue; }
                    if (str_contains($sql, "o.status IN ('pending', 'complete')") && !in_array($order->status, ['pending', 'complete'], true)) { continue; }
                    $ids[] = $id;
                }
                sort($ids);
                return array_map(static fn (int $id): array => ['edd_order_id' => (string) $id], array_slice($ids, 0, 50));
            }
            throw new \LogicException('unexpected wpdb query: ' . $sql);
        }
    }
    const ARRAY_A = 'ARRAY_A';

    class WC_Payment_Gateway
    {
        public function is_available() { return true; }
    }

    final class WC_Order
    {
        public array $meta = [];
        public array $completions = [];
        public array $notes = [];

        /** The account the order belongs to; 0 for a guest's order. */
        public int $customer = 77;

        public function __construct(public int $id, public string $status, public string $total = '7.00', public string $currency = 'USD') {}
        public function get_order_key(): string { return 'wc_order_key' . $this->id; }
        public function get_checkout_order_received_url(): string { return 'https://shop.test/checkout/order-received/' . $this->id . '/?key=' . $this->get_order_key(); }
        public function get_id(): int { return $this->id; }
        public function get_status(): string { return $this->status; }
        public function get_payment_method(): string { return 'openreceive'; }
        public function get_customer_id(): int { return $this->customer; }
        public function get_currency(): string { return $this->currency; }
        public function get_checkout_payment_url(): string { return 'https://shop.test/checkout/order-pay/' . $this->id . '/?pay_for_order=true'; }
        public function get_total(): string { return $this->total; }
        public function get_order_number(): string { return (string) $this->id; }
        public function needs_payment(): bool { return in_array($this->status, ['pending', 'failed'], true) && (float) $this->total > 0; }
        public function is_paid(): bool { return in_array($this->status, ['processing', 'completed'], true); }
        public function update_meta_data(string $key, mixed $value): void { $this->meta[$key] = $value; }
        public function delete_meta_data(string $key): void { unset($this->meta[$key]); }
        public function save_meta_data(): void {}
        public function get_meta(string $key): mixed { return $this->meta[$key] ?? ''; }
        public function add_order_note(string $note): void { $this->notes[] = $note; }
        public function payment_complete(string $hash): void
        {
            $this->completions[] = $hash;
            $this->status = 'processing';
        }
    }

    /** The two stores' tables. */
    final class Store
    {
        /** @var array<int, WC_Order> */
        public static array $wc = [];
        /** @var array<int, \EDD\Orders\Order> */
        public static array $edd = [];
        /** @var array<int, array<string, string>> */
        public static array $eddMeta = [];
        /** @var array<int, list<string>> */
        public static array $eddNotes = [];

        /** The order the visitor is on the order-pay page of, or 0 on any other page. */
        public static int $payPage = 0;
        /** The order-received or My Account view-order page the visitor is on: its endpoint and the order in its link. */
        public static array $endpoint = ['', 0];
        /** Whether the visitor is on Easy Digital Downloads' receipt page, and whether it lets them see the receipt. */
        public static bool $eddReceiptPage = false;
        public static bool $eddShowsReceipt = false;
        /** The signed-in visitor; 0 when not signed in. */
        public static int $user = 77;
        /** @var array<string, string> the cookies the page set */
        public static array $cookies = [];
        /** @var list<string> the files the page loads */
        public static array $files = [];
        /** @var list<string> the store's log */
        public static array $log = [];

        public static function reset(): void
        {
            self::$payPage = 0;
            self::$endpoint = ['', 0];
            self::$eddReceiptPage = false;
            self::$eddShowsReceipt = false;
            self::$user = 77;
            self::$cookies = [];
            self::$files = [];
            self::$log = [];
            wpdb::$schema = false;
            wpdb::$payments = null;
            self::$wc = [];
            self::$edd = [];
            self::$eddMeta = [];
            self::$eddNotes = [];
        }
    }

    function wc_get_order(int $id): WC_Order|false { return Store::$wc[$id] ?? false; }
    function wc_get_orders(array $query): array
    {
        $found = array_filter(Store::$wc, static fn (WC_Order $order): bool =>
            in_array($order->status, $query['status'], true) && ($order->meta[$query['meta_key']] ?? null) === $query['meta_value']);
        ksort($found);
        return array_slice(array_values($found), 0, $query['limit']);
    }
    function get_current_user_id(): int { return Store::$user; }
    function get_woocommerce_currency(): string { return 'USD'; }
    function is_checkout_pay_page(): bool { return Store::$payPage > 0; }
    function is_order_received_page(): bool { return Store::$endpoint[0] === 'order-received'; }
    function is_view_order_page(): bool { return Store::$endpoint[0] === 'view-order'; }
    function get_query_var(string $name): mixed { return $name === 'order-pay' ? Store::$payPage : ($name === Store::$endpoint[0] ? Store::$endpoint[1] : ''); }
    function WC(): object { return new class { public ?object $session = null; }; }
    const HOUR_IN_SECONDS = 3600;
    const OPENRECEIVE_PLUGIN_FILE = '/plugins/openreceive/openreceive.php';
    const OPENRECEIVE_PLUGIN_VERSION = 'test';
    function wp_salt(string $scheme = 'auth'): string { return 'unit-test-salt'; }
    function is_ssl(): bool { return true; }
    function nocache_headers(): void {}
    function plugin_dir_url(string $file): string { return 'https://shop.test/plugins/openreceive/'; }
    function wp_enqueue_style(string $handle, string $src = ''): void { Store::$files[] = $src; }
    function wp_enqueue_script_module(string $handle, string $src = ''): void { Store::$files[] = $src; }
    function wp_enqueue_script(string $handle, string $src = ''): void { Store::$files[] = $src; }
    function sanitize_text_field(string $value): string { return $value; }
    function wp_unslash(mixed $value): mixed { return $value; }
    function esc_attr(string $text): string { return htmlspecialchars($text, ENT_QUOTES); }
    function wp_create_nonce(string $action): string { return 'nonce'; }
    function rest_url(string $path = ''): string { return 'https://shop.test/wp-json/' . $path; }
    function untrailingslashit(string $value): string { return rtrim($value, '/'); }
    function absint(mixed $value): int { return abs((int) $value); }
    function wc_get_logger(): object
    {
        return new class {
            public function error(string $message, array $context = []): void { Store::$log[] = $message; }
        };
    }
    function esc_html(string $text): string { return htmlspecialchars($text, ENT_QUOTES); }
    function esc_html__(string $text, string $domain = 'default'): string { return htmlspecialchars($text, ENT_QUOTES); }
    function esc_url(string $url): string { return $url; }
    /** A wallet code is saved; the relay in it does not resolve, and no scenario may need it to. */
    function get_option(string $name, mixed $default = false): mixed
    {
        $hex = str_repeat('b8', 32);
        return $name === 'woocommerce_openreceive_settings'
            ? ['nwc_uri' => \OpenReceive\WP\Secrets::encrypt("nostr+walletconnect://{$hex}?relay=wss%3A%2F%2Frelay.example.invalid&secret={$hex}")]
            : $default;
    }
    const AUTH_KEY = 'unit-test-auth-key';
    const SECURE_AUTH_KEY = 'unit-test-secure-auth-key';
    function __(string $text, string $domain = 'default'): string { return $text; }

    function edd_get_order(int $id): ?\EDD\Orders\Order { return Store::$edd[$id] ?? null; }
    function edd_get_order_by(string $field, string $value): ?\EDD\Orders\Order
    {
        foreach (Store::$edd as $order) { if ($field === 'payment_key' && $order->payment_key === $value) { return $order; } }
        return null;
    }
    function edd_get_option(string $name, mixed $default = false): mixed { return in_array($name, ['confirmation_page', 'success_page'], true) ? 9 : $default; }
    function is_page(mixed $pages = ''): bool { return Store::$eddReceiptPage; }
    function edd_get_purchase_session(): array { return []; }
    function edd_can_view_receipt(\EDD\Orders\Order $order): bool { return Store::$eddShowsReceipt; }
    function edd_get_receipt_page_uri(int $id): string { return 'https://shop.test/receipt/?id=' . $id; }
    function edd_currency_decimal_filter(int $decimals, string $currency): int { return 2; }
    function edd_update_order_meta(int $id, string $key, mixed $value): void { Store::$eddMeta[$id][$key] = (string) $value; }
    function edd_get_order_meta(int $id, string $key, bool $single = false): mixed { return Store::$eddMeta[$id][$key] ?? ''; }
    function edd_delete_order_meta(int $id, string $key): void { unset(Store::$eddMeta[$id][$key]); }
    function edd_update_order_status(int $id, string $status): void { Store::$edd[$id]->status = $status; }
    function edd_set_payment_transaction_id(int $id, string $hash): void {}
    function edd_insert_payment_note(int $id, string $note): void { Store::$eddNotes[$id][] = $note; }
}

namespace OpenReceive\WP {
    /** In place of PHP's setcookie(), for the plugin's classes: what the page would set. */
    function setcookie(string $name, string $value = '', array $options = []): bool
    {
        \Store::$cookies[$name] = $value;
        return true;
    }
}

namespace EDD\Orders {
    final class Order
    {
        public string $gateway = 'openreceive';
        public string $type = 'sale';
        public string $currency = 'USD';
        public string $total = '7.00';
        public string $payment_key = 'key';
        public int $user_id = 77;

        public function __construct(public int $id, public string $status) {}
        public function get_number(): string { return (string) $this->id; }
    }
}

namespace {
    use Nyholm\Psr7\Factory\Psr17Factory;
    use OpenReceive\Rates\StaticPriceProvider;
    use OpenReceive\Server\Engine;
    use OpenReceive\Server\Service;
    use OpenReceive\Storage\PaymentsSchema;
    use OpenReceive\Storage\PdoConnection;
    use OpenReceive\Storage\SqlPaymentRepository;
    use OpenReceive\Testing\FakeWallet;
    use OpenReceive\WP\EddOrderHost;
    use OpenReceive\WP\Gateway;
    use OpenReceive\WP\Plugin;
    use OpenReceive\WP\StoreHost;
    use Psr\Log\AbstractLogger;

    require dirname(__DIR__) . '/vendor/autoload.php';

    /** A shop over a fresh SQLite database; `run(...)` settles what is due and returns a row reader. */
    final class Shop
    {
        public int $now = 1_700_000_000;
        public FakeWallet $wallet;
        public \PDO $pdo;
        public SqlPaymentRepository $repository;
        public Engine $engine;
        /** @var list<string> */
        public array $logs = [];

        public function __construct()
        {
            $GLOBALS['wpdb'] = new wpdb();
            Store::reset();
            $clock = fn (): int => $this->now;
            $this->wallet = new FakeWallet($clock);
            $this->pdo = new \PDO('sqlite::memory:');
            $db = new PdoConnection($this->pdo);
            // The plugin's own table names: the hosts read the paid attempt by them.
            PaymentsSchema::migrate($db, 'wp_openreceive_payments', 'wp_openreceive_meta');
            $this->repository = new SqlPaymentRepository($db, $clock, 'wp_openreceive_payments', 'wp_openreceive_meta');
            // The currencies the plugin's own service prices (Plugin::service), at the static prices: USD and AUD.
            $service = new Service($this->wallet, new StaticPriceProvider(), [], Plugin::priceCurrencies(), $clock);
            $logs = &$this->logs;
            $logger = new class ($logs) extends AbstractLogger {
                /** @param list<string> $lines */
                public function __construct(private array &$lines) {}
                public function log($level, string|\Stringable $message, array $context = []): void { $this->lines[] = "{$level}: {$message}"; }
            };
            $this->engine = new Engine(new StoreHost(), $this->repository, $service, true, false, null, null, $logger, '/openreceive/v1', new Psr17Factory());
        }

        /** @return array{status: int, body: array<string, mixed>} what the payment page's own request for an invoice is answered */
        public function checkout(string $reference): array
        {
            $factory = new Psr17Factory();
            $request = $factory->createServerRequest('POST', 'http://shop.test/openreceive/v1/checkouts')->withHeader('content-type', 'application/json')
                ->withBody($factory->createStream(json_encode(['reference' => $reference], JSON_THROW_ON_ERROR)));
            $response = $this->engine->psr15Handler()->handle($request);
            return ['status' => $response->getStatusCode(), 'body' => json_decode((string) $response->getBody(), true, 512, JSON_THROW_ON_ERROR)];
        }

        /** @return array<string, mixed> the committed checkout, for what the store says the order costs */
        public function mint(string $reference): array
        {
            $price = (new StoreHost())->amountFor($reference);
            unset($price['description']);
            $checkout = $this->engine->service()->createCheckout(['reference' => $reference, 'amount' => $price]);
            $this->repository->commitAttempt($reference, $checkout['payment_hash'], $checkout);
            return $checkout;
        }

        /** An attempt that is a swap: the order's invoice, with the provider order that pays it. Returns its hash. */
        public function swap(string $reference, string $asset): string
        {
            $checkout = $this->mintOnly($reference);
            $this->repository->commitAttempt($reference, $checkout['payment_hash'], $checkout, ['version' => 1, 'provider_order' => [
                'provider' => 'fixedfloat', 'provider_order_id' => 'o-' . $asset, 'provider_token' => 't', 'pay_in_asset' => $asset,
                'deposit_address' => 'addr', 'deposit_amount' => '1.05', 'expires_at' => $this->now + 900, 'state' => 'awaiting_deposit',
            ]]);
            return $checkout['payment_hash'];
        }

        /** @return array<string, mixed> an invoice for what the store says the order costs, not yet committed */
        private function mintOnly(string $reference): array
        {
            $price = (new StoreHost())->amountFor($reference);
            unset($price['description']);
            return $this->engine->service()->createCheckout(['reference' => $reference, 'amount' => $price]);
        }

        public function pay(string $hash): void
        {
            $this->wallet->settleInvoice($hash, $this->now + 1);
        }

        /** A reconcile pass past the gate, then the store's repair, as a scheduled run does. */
        public function pass(): string
        {
            $this->now += 15;
            $reason = (string) $this->engine->maybeReconcile()['reason'];
            StoreHost::repair();
            return $reason;
        }

        public function status(string $hash): ?string
        {
            return $this->repository->findByPaymentHash($hash)?->status;
        }

        /** @return list<string> */
        public function warnings(): array
        {
            return array_values(array_filter($this->logs, static fn (string $line): bool => str_starts_with($line, 'warning: ') || str_starts_with($line, 'error: ')));
        }
    }

    /** A merchant cancels a WooCommerce order, then the invoice settles. */
    function wooCancelled(): array
    {
        $shop = new Shop();
        $order = Store::$wc[1] = new WC_Order(1, 'pending');
        $invoice = $shop->mint('1');
        $order->status = 'cancelled';
        $amount = (new StoreHost())->amountFor('1');
        $shop->pay($invoice['payment_hash']);
        $shop->pass();
        $shop->pass();
        return [
            'amount_for_after_cancel' => $amount,
            'row' => $shop->status($invoice['payment_hash']),
            'order_status' => $order->status,
            'payment_complete_calls' => count($order->completions),
            'marker' => $order->meta['_openreceive_completion_pending'] ?? null,
            'hash_recorded' => ($order->meta['_openreceive_payment_hash'] ?? null) === $invoice['payment_hash'],
            'notes' => $order->notes,
            'logs' => $shop->logs,
        ];
    }

    /** A merchant reopens a cancelled order whose payment already arrived. */
    function wooCancelledThenReopened(): array
    {
        $shop = new Shop();
        $order = Store::$wc[1] = new WC_Order(1, 'pending');
        $invoice = $shop->mint('1');
        $order->status = 'cancelled';
        $shop->pay($invoice['payment_hash']);
        $shop->pass();
        $order->status = 'pending';
        StoreHost::repair();
        return ['order_status' => $order->status, 'payment_complete_calls' => count($order->completions), 'marker' => $order->meta['_openreceive_completion_pending'] ?? null];
    }

    /** The WooCommerce order is deleted outright; another order settles in the same passes. */
    function wooDeleted(): array
    {
        $shop = new Shop();
        Store::$wc[1] = new WC_Order(1, 'pending');
        $doomed = $shop->mint('1');
        $live = Store::$wc[2] = new WC_Order(2, 'pending');
        $liveInvoice = $shop->mint('2');
        unset(Store::$wc[1]);
        $shop->pay($doomed['payment_hash']);
        $shop->pay($liveInvoice['payment_hash']);
        $reasons = [$shop->pass(), $shop->pass(), $shop->pass()];
        return [
            'row' => $shop->status($doomed['payment_hash']),
            'live_row' => $shop->status($liveInvoice['payment_hash']),
            'live_order' => $live->status,
            'reasons' => $reasons,
            'warning' => $shop->warnings()[0] ?? null,
            'warning_count' => count($shop->warnings()),
        ];
    }

    /** An Easy Digital Downloads order is revoked, then the invoice settles. */
    function eddRevoked(): array
    {
        $shop = new Shop();
        $order = Store::$edd[1] = new \EDD\Orders\Order(1, 'pending');
        $reference = EddOrderHost::reference(1);
        $invoice = $shop->mint($reference);
        $order->status = 'revoked';
        $amount = (new StoreHost())->amountFor($reference);
        $shop->pay($invoice['payment_hash']);
        $shop->pass();
        $shop->pass();
        return [
            'amount_for_after_cancel' => $amount,
            'row' => $shop->status($invoice['payment_hash']),
            'order_status' => $order->status,
            'marker' => Store::$eddMeta[1]['_openreceive_completion_pending'] ?? null,
            'hash_recorded' => (Store::$eddMeta[1]['_openreceive_payment_hash'] ?? null) === $invoice['payment_hash'],
            'notes' => Store::$eddNotes[1] ?? [],
            'logs' => $shop->logs,
        ];
    }

    /** The EDD order row is gone. */
    function eddDeleted(): array
    {
        $shop = new Shop();
        Store::$edd[1] = new \EDD\Orders\Order(1, 'pending');
        $reference = EddOrderHost::reference(1);
        $invoice = $shop->mint($reference);
        unset(Store::$edd[1]);
        $shop->pay($invoice['payment_hash']);
        $shop->pass();
        return ['row' => $shop->status($invoice['payment_hash']), 'warning' => $shop->warnings()[0] ?? null];
    }

    /**
     * 50 revoked orders with stuck markers sit ahead, by order id, of one
     * recoverable order: repair reads the 50 oldest markers each pass.
     */
    function eddStuckMarkersAheadOfARecoverableOrder(): array
    {
        $shop = new Shop();
        for ($id = 1; $id <= 50; $id++) {
            $stuck = Store::$edd[$id] = new \EDD\Orders\Order($id, 'pending');
            $reference = EddOrderHost::reference($id);
            $invoice = $shop->mint($reference);
            $stuck->status = 'revoked';
            $shop->pay($invoice['payment_hash']);
        }
        $shop->pass();
        $order = Store::$edd[51] = new \EDD\Orders\Order(51, 'pending');
        // The settlement committed and the process died before afterPaid.
        $reference = EddOrderHost::reference(51);
        $invoice = $shop->mint($reference);
        $shop->repository->markPaidOnce($invoice['payment_hash'], $shop->now, null, [new StoreHost(), 'onPaid']);
        for ($pass = 0; $pass < 3; $pass++) { StoreHost::repair(); }
        return ['stuck_markers' => count(array_filter(Store::$eddMeta, static fn (array $meta): bool => ($meta['_openreceive_completion_pending'] ?? '') === 'yes')), 'recoverable_status' => $order->status];
    }

    /** A WooCommerce order paid by the invoice made for its total. */
    function wooPaid(): array
    {
        $shop = new Shop();
        $order = Store::$wc[1] = new WC_Order(1, 'pending');
        $invoice = $shop->mint('1');
        $shop->pay($invoice['payment_hash']);
        $shop->pass();
        return ['order_status' => $order->status, 'payment_complete_calls' => count($order->completions), 'paid_price' => $order->meta['_openreceive_paid_price'] ?? null, 'notes' => $order->notes];
    }

    /** A WooCommerce order's total changes after its invoice is made, then the invoice settles. */
    function wooTotalChanged(): array
    {
        $shop = new Shop();
        $order = Store::$wc[1] = new WC_Order(1, 'pending');
        $invoice = $shop->mint('1');
        $order->total = '507.00';
        $shop->pay($invoice['payment_hash']);
        $shop->pass();
        $shop->pass();
        return [
            'row' => $shop->status($invoice['payment_hash']),
            'order_status' => $order->status,
            'payment_complete_calls' => count($order->completions),
            'marker' => $order->meta['_openreceive_completion_pending'] ?? null,
            'flag' => $order->meta['_openreceive_paid_other_total'] ?? null,
            'paid_price' => $order->meta['_openreceive_paid_price'] ?? null,
            'notes' => $order->notes,
        ];
    }

    /**
     * The order carries no paid price, and here its attempt cannot be read
     * either (this wpdb stand-in answers no payments query): the order is not
     * completed on trust. integration.php runs the readable case on real tables.
     */
    function wooNoReadablePaidPrice(): array
    {
        $shop = new Shop();
        $order = Store::$wc[1] = new WC_Order(1, 'pending');
        $invoice = $shop->mint('1');
        $shop->repository->markPaidOnce($invoice['payment_hash'], $shop->now, null, [new StoreHost(), 'onPaid']);
        unset($order->meta['_openreceive_paid_price']);
        StoreHost::repair();
        return ['order_status' => $order->status, 'payment_complete_calls' => count($order->completions), 'notes' => $order->notes];
    }

    /** An Easy Digital Downloads order paid by the invoice made for its total. */
    function eddPaid(): array
    {
        $shop = new Shop();
        $order = Store::$edd[1] = new \EDD\Orders\Order(1, 'pending');
        $invoice = $shop->mint(EddOrderHost::reference(1));
        $shop->pay($invoice['payment_hash']);
        $shop->pass();
        return ['order_status' => $order->status, 'paid_price' => Store::$eddMeta[1]['_openreceive_paid_price'] ?? null, 'notes' => Store::$eddNotes[1] ?? []];
    }

    /**
     * Easy Digital Downloads rebuilds a resumed order at a higher total after
     * its invoice is made, then the first invoice settles.
     */
    function eddTotalChanged(): array
    {
        $shop = new Shop();
        $order = Store::$edd[1] = new \EDD\Orders\Order(1, 'pending');
        $invoice = $shop->mint(EddOrderHost::reference(1));
        $order->total = '507.000000000';
        $shop->pay($invoice['payment_hash']);
        $shop->pass();
        $shop->pass();
        return [
            'row' => $shop->status($invoice['payment_hash']),
            'order_status' => $order->status,
            'marker' => Store::$eddMeta[1]['_openreceive_completion_pending'] ?? null,
            'flag' => Store::$eddMeta[1]['_openreceive_paid_other_total'] ?? null,
            'paid_price' => Store::$eddMeta[1]['_openreceive_paid_price'] ?? null,
            'notes' => Store::$eddNotes[1] ?? [],
        ];
    }

    /**
     * The store sells in USD today. One order was placed in AUD, which the
     * price feeds quote, and one in KES, which they do not: each is priced in
     * its own currency, or has no price here at all.
     */
    function ordersInAnotherCurrencyThanTheStores(): array
    {
        $shop = new Shop();
        Store::$wc[1] = new WC_Order(1, 'pending', '7.00', 'AUD');
        Store::$wc[2] = new WC_Order(2, 'pending', '7.00', 'KES');
        $edd = Store::$edd[3] = new \EDD\Orders\Order(3, 'pending');
        $edd->currency = 'AUD';
        $eddUnquoted = Store::$edd[4] = new \EDD\Orders\Order(4, 'pending');
        $eddUnquoted->currency = 'KES';
        return [
            'woo_quoted' => $shop->checkout('1'),
            'woo_unquoted' => $shop->checkout('2'),
            'edd_quoted' => $shop->checkout(EddOrderHost::reference(3)),
            'edd_unquoted' => $shop->checkout(EddOrderHost::reference(4)),
            'errors' => $shop->warnings(),
        ];
    }

    /** The order-pay page of each of those orders: whether the gateway is offered, and what the receipt shows. */
    function payPageOfAnOrderInAnotherCurrencyThanTheStores(): array
    {
        new Shop();
        wpdb::$schema = true;
        Store::$wc[1] = new WC_Order(1, 'pending', '7.00', 'AUD');
        Store::$wc[2] = new WC_Order(2, 'pending', '7.00', 'KES');
        $gateway = (new \ReflectionClass(Gateway::class))->newInstanceWithoutConstructor();
        $offered = [];
        foreach ([0, 1, 2] as $page) {
            Store::$payPage = $page;
            $offered[$page] = $gateway->is_available();
        }
        ob_start();
        $gateway->receipt_page(2);
        $receipt = (string) ob_get_clean();
        return ['offered_at_checkout' => $offered[0], 'offered_for_quoted' => $offered[1], 'offered_for_unquoted' => $offered[2], 'receipt' => $receipt, 'log' => Store::$log];
    }

    /**
     * A shop whose pages read the attempts, on today's clock: the pages ask the
     * server's own time whether a swap is still inside its refund window.
     */
    function shopWithPages(): Shop
    {
        $shop = new Shop();
        $shop->now = time() - 60;
        wpdb::$schema = true;
        wpdb::$payments = $shop->pdo;
        return $shop;
    }

    /**
     * One WooCommerce page view. prepareReceipt runs before the page renders,
     * for every visitor. Then WooCommerce prints the page: the receipt of an
     * order that can be paid, or the hook of a closed order's page, and neither
     * unless it shows this visitor the order ($shown).
     *
     * @return array{html: string, cookies: array<string, string>, files: bool}
     */
    function wooPage(string $endpoint, int $id, string $key, int $user, bool $shown): array
    {
        Store::$payPage = $endpoint === 'order-pay' ? $id : 0;
        Store::$endpoint = $endpoint === 'order-pay' ? ['', 0] : [$endpoint, $id];
        Store::$user = $user;
        Store::$cookies = [];
        Store::$files = [];
        $_GET = $key === '' ? [] : ['key' => $key];
        Gateway::prepareReceipt();
        ob_start();
        if ($endpoint === 'order-pay') {
            if ($shown && Store::$wc[$id]->needs_payment()) { (new \ReflectionClass(Gateway::class))->newInstanceWithoutConstructor()->receipt_page($id); }
            // WooCommerce fires this at the foot of the pay page whatever it printed above.
            Gateway::closedPayPage();
        } elseif ($shown) {
            Gateway::closedOrderPage($id);
        }
        return ['html' => (string) ob_get_clean(), 'cookies' => Store::$cookies, 'files' => Store::$files !== []];
    }

    /** @return list<string> the swaps the page has a refund screen for, top to bottom */
    function refundScreens(string $html): array
    {
        preg_match_all('/<openreceive-checkout refund-only reference="[^"]+" prefix="[^"]+" csrf-header="X-WP-Nonce" resume-payment-hash="([0-9a-f]{64})"><\/openreceive-checkout>/', $html, $found);
        return $found[1];
    }

    /** @return array{0: string, 1: string}|null the attempt the page's checkout resumes: its hash and rail */
    function resumed(string $html): ?array
    {
        return preg_match('/<openreceive-checkout resumable="true"[^>]* resume-payment-hash="([0-9a-f]{64})" resume-payment-rail="([a-z]+)"/', $html, $found) === 1 ? [$found[1], $found[2]] : null;
    }

    /** The pages of WooCommerce orders a payer comes back to, and what each carries. */
    function wooReturnPages(): array
    {
        $shop = shopWithPages();
        $key = static fn (int $id): string => Store::$wc[$id]->get_order_key();
        $result = [];

        // An order that can still be paid, with two swaps and then a Lightning invoice.
        $open = Store::$wc[1] = new WC_Order(1, 'pending');
        $open->customer = 0;
        $first = $shop->swap('1', 'USDT_TRON');
        $shop->now += 10;
        $second = $shop->swap('1', 'SOL_SOL');
        $page = wooPage('order-pay', 1, $key(1), 0, true);
        $result['open_two_swaps'] = ['resumed' => resumed($page['html']) === [$second, 'swap'], 'refund_screens' => refundScreens($page['html']) === [$first],
            'refund_screen_first' => strpos($page['html'], 'refund-only') < strpos($page['html'], 'resumable="true"'), 'cookie' => array_keys($page['cookies']), 'files' => $page['files']];
        $shop->now += 10;
        $invoice = $shop->mint('1')['payment_hash'];
        $page = wooPage('order-pay', 1, $key(1), 0, true);
        $result['open_lightning_newest'] = ['resumed' => resumed($page['html']) === [$invoice, 'lightning'], 'refund_screens' => refundScreens($page['html']) === [$second, $first]];
        $page = wooPage('order-pay', 1, 'wc_order_notthekey', 0, false);
        $result['open_wrong_key'] = $page;
        // The order's other pages show no checkout while it can be paid, and so nothing of ours.
        $result['open_order_received'] = wooPage('order-received', 1, $key(1), 0, true);

        // A guest's order, cancelled with a swap that never settled.
        $closed = Store::$wc[2] = new WC_Order(2, 'pending');
        $closed->customer = 0;
        $swap = $shop->swap('2', 'USDT_TRON');
        $closed->status = 'cancelled';
        foreach (['order-pay', 'order-received'] as $endpoint) {
            $page = wooPage($endpoint, 2, $key(2), 0, true);
            Store::$user = 0;
            $_COOKIE = $page['cookies'];
            $result['closed_' . $endpoint] = ['refund_screens' => refundScreens($page['html']) === [$swap], 'checkout' => str_contains($page['html'], 'resumable'),
                'token' => str_contains($page['html'], '<meta name="csrf-token" content="nonce">'), 'cookie' => array_keys($page['cookies']), 'files' => $page['files'],
                'cookie_authorizes' => (new StoreHost())->authorize(new \OpenReceive\Server\AuthorizeContext('swap.read', null, ['reference' => '2']))];
            $_COOKIE = [];
            $result['closed_' . $endpoint . '_wrong_key'] = wooPage($endpoint, 2, 'wc_order_notthekey', 0, false);
            $result['closed_' . $endpoint . '_no_key'] = wooPage($endpoint, 2, '', 0, false);
        }
        // WooCommerce asks a returning guest for the order's email first: the hook does not fire.
        $result['closed_order_received_withheld'] = wooPage('order-received', 2, $key(2), 0, false)['html'];
        // A guest's order is not on any My Account page; were WooCommerce to show it there, nothing is added.
        $result['closed_view_order_guest'] = wooPage('view-order', 2, '', 77, true);

        // Closed orders with nothing to refund: a Lightning invoice only, and a swap that settled.
        $plain = Store::$wc[3] = new WC_Order(3, 'pending');
        $plain->customer = 0;
        $shop->mint('3');
        $plain->status = 'cancelled';
        $paid = Store::$wc[4] = new WC_Order(4, 'pending');
        $paid->customer = 0;
        $settled = $shop->swap('4', 'USDT_TRON');
        $shop->pay($settled);
        $shop->pass();
        $result['paid_by_swap_status'] = $paid->status;
        foreach ([3 => 'lightning_only', 4 => 'settled_swap'] as $id => $name) {
            foreach (['order-pay', 'order-received'] as $endpoint) { $result['closed_' . $name][$endpoint] = wooPage($endpoint, $id, $key($id), 0, true); }
        }

        // An order that belongs to account 77, cancelled with a swap that never settled.
        $owned = Store::$wc[5] = new WC_Order(5, 'pending');
        $ownedSwap = $shop->swap('5', 'USDT_TRON');
        $owned->status = 'cancelled';
        foreach (['view-order' => '', 'order-received' => $key(5)] as $endpoint => $link) {
            $page = wooPage($endpoint, 5, $link, 77, true);
            $result['owned_' . $endpoint] = ['refund_screens' => refundScreens($page['html']) === [$ownedSwap], 'cookie' => array_keys($page['cookies']), 'files' => $page['files']];
            // Another customer, and a visitor who is not signed in: even if WooCommerce showed them the page.
            $result['owned_' . $endpoint . '_other_customer'] = wooPage($endpoint, 5, $link, 78, true);
            $result['owned_' . $endpoint . '_signed_out'] = wooPage($endpoint, 5, $link, 0, true);
        }
        $result['owned_order_received_wrong_key'] = wooPage('order-received', 5, 'wc_order_notthekey', 77, false);
        // The pay page is opened with the order's key, as it is for an order that can be paid.
        $page = wooPage('order-pay', 5, $key(5), 0, true);
        $result['owned_order_pay'] = ['refund_screens' => refundScreens($page['html']) === [$ownedSwap], 'cookie' => array_keys($page['cookies'])];
        return $result;
    }

    /**
     * One view of Easy Digital Downloads' receipt page: prepareReceipt before it
     * renders, then the receipt, which EDD prints only for a visitor it lets see it.
     *
     * @return array{html: string, cookies: array<string, string>, files: bool}
     */
    function eddPage(int $id, bool $allowed): array
    {
        Store::$eddReceiptPage = true;
        Store::$eddShowsReceipt = $allowed;
        Store::$cookies = [];
        Store::$files = [];
        $_GET = ['payment_key' => Store::$edd[$id]->payment_key];
        \OpenReceive\WP\EddGateway::prepareReceipt();
        ob_start();
        if ($allowed) { \OpenReceive\WP\EddGateway::receipt(Store::$edd[$id]); }
        return ['html' => (string) ob_get_clean(), 'cookies' => Store::$cookies, 'files' => Store::$files !== []];
    }

    /** The receipts of Easy Digital Downloads orders a payer comes back to, and what each carries. */
    function eddReturnPages(): array
    {
        $shop = shopWithPages();
        $order = static function (int $id): \EDD\Orders\Order {
            $order = Store::$edd[$id] = new \EDD\Orders\Order($id, 'pending');
            $order->payment_key = 'key-' . $id;
            return $order;
        };
        $result = [];

        $order(1);
        $first = $shop->swap('edd-1', 'USDT_TRON');
        $shop->now += 10;
        $second = $shop->swap('edd-1', 'SOL_SOL');
        $page = eddPage(1, true);
        $result['open_two_swaps'] = ['resumed' => resumed($page['html']) === [$second, 'swap'], 'refund_screens' => refundScreens($page['html']) === [$first],
            'refund_screen_first' => strpos($page['html'], 'refund-only') < strpos($page['html'], 'resumable="true"'), 'cookie' => array_keys($page['cookies']), 'files' => $page['files']];

        $closed = $order(2);
        $swap = $shop->swap('edd-2', 'USDT_TRON');
        $closed->status = 'abandoned';
        $page = eddPage(2, true);
        Store::$user = 0;
        $_COOKIE = $page['cookies'];
        $result['closed'] = ['refund_screens' => refundScreens($page['html']) === [$swap], 'checkout' => str_contains($page['html'], 'resumable'),
            'token' => str_contains($page['html'], '<meta name="csrf-token" content="nonce">'), 'cookie' => array_keys($page['cookies']), 'files' => $page['files'],
            'cookie_authorizes' => (new StoreHost())->authorize(new \OpenReceive\Server\AuthorizeContext('swap.read', null, ['reference' => 'edd-2']))];
        $_COOKIE = [];
        $result['closed_not_allowed'] = eddPage(2, false);
        // The receipt printed on a page that never checked the visitor: nothing.
        ob_start();
        \OpenReceive\WP\EddGateway::receipt($closed);
        $result['closed_unprepared'] = (string) ob_get_clean();

        $plain = $order(3);
        $shop->mint('edd-3');
        $plain->status = 'abandoned';
        $result['closed_lightning_only'] = eddPage(3, true);
        return $result;
    }

    $scenarios = ['wooReturnPages', 'eddReturnPages', 'wooCancelled', 'wooCancelledThenReopened', 'wooDeleted', 'eddRevoked', 'eddDeleted', 'eddStuckMarkersAheadOfARecoverableOrder', 'wooPaid', 'wooTotalChanged', 'wooNoReadablePaidPrice', 'eddPaid', 'eddTotalChanged', 'ordersInAnotherCurrencyThanTheStores', 'payPageOfAnOrderInAnotherCurrencyThanTheStores'];
    $results = [];
    foreach ($scenarios as $scenario) { $results[$scenario] = $scenario(); }
    echo json_encode($results, JSON_THROW_ON_ERROR), "\n";
}
