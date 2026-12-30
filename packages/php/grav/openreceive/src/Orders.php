<?php

declare(strict_types=1);

namespace OpenReceiveGrav;

use OpenReceive\Server\ReturnAttempts;
use OpenReceive\Storage\DatabaseConnection;
use OpenReceive\Storage\SqlPaymentRepository;

/**
 * The plugin's orders, beside the engine's tables in the same SQLite file.
 * An order is one visitor buying one offer: its price is fixed when it is
 * made, and a paid one opens what it bought, for good.
 *
 * A visitor is the browser that made the order (a random cookie, of which
 * only the hash is stored) or the account signed in when it did. An order's
 * link, shown once it is paid, opens it in another browser.
 *
 * @phpstan-type Order array{id: int|string, reference: string, token: string, kind: string, offer: string, name: string, page: string, price: string, currency: string, file: string, username: string|null, status: string, created_at: int|string, paid_at: int|string|null, payment_hash: string|null}
 */
final class Orders
{
    public const AWAITING = 'awaiting';
    public const PAID = 'paid';

    /** How many browsers one paid order opens in, so a link posted in public opens it for a few and not for everybody. */
    public const MAX_BROWSERS = 10;

    public function __construct(private readonly DatabaseConnection $db)
    {
    }

    public function migrate(): void
    {
        $this->db->execute('CREATE TABLE IF NOT EXISTS openreceive_orders (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            reference TEXT NOT NULL UNIQUE,
            token TEXT NOT NULL UNIQUE,
            kind TEXT NOT NULL,
            offer TEXT NOT NULL,
            name TEXT NOT NULL,
            page TEXT NOT NULL,
            price TEXT NOT NULL,
            currency TEXT NOT NULL,
            file TEXT NOT NULL,
            username TEXT,
            status TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            paid_at INTEGER,
            payment_hash TEXT
        )');
        $this->db->execute('CREATE INDEX IF NOT EXISTS openreceive_orders_username ON openreceive_orders (username)');
        $this->db->execute('CREATE TABLE IF NOT EXISTS openreceive_browsers (
            browser TEXT NOT NULL,
            order_id INTEGER NOT NULL,
            PRIMARY KEY (browser, order_id)
        )');
    }

    /**
     * The order this visitor pays for this offer: the one they left unpaid, at
     * the same price, or a new one. What they already paid for and keep (a file,
     * a locked part) is returned as it is. An offer its author gave no name
     * goes by its file's name or the page's title, which the payer sees.
     *
     * @return Order
     */
    public function open(Offer $offer, string $page, string $title, string $browser, ?string $username, int $now): array
    {
        return $this->db->transaction(function () use ($offer, $page, $title, $browser, $username, $now): array {
            foreach ($this->visitors($browser, $username, $offer->key) as $order) {
                if ($order['status'] === self::PAID ? $offer->kind !== Offer::BUTTON : $order['price'] === $offer->price && $order['currency'] === $offer->currency) {
                    return $order;
                }
            }
            $reference = 'OR-' . strtoupper(bin2hex(random_bytes(6)));
            $this->db->execute(
                'INSERT INTO openreceive_orders (reference, token, kind, offer, name, page, price, currency, file, username, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [$reference, bin2hex(random_bytes(16)), $offer->kind, $offer->key, $offer->name ?: ($offer->file ?: $title), $page, $offer->price, $offer->currency, $offer->file, $username, self::AWAITING, $now],
            );
            $order = $this->find($reference) ?? throw new \RuntimeException('The order was not saved.');
            $this->admit((int) $order['id'], $browser);
            return $order;
        });
    }

    /**
     * What an unpaid order's checkout brings back when its visitor takes the
     * order up again (ReturnAttempts): the attempt the checkout resumes, and
     * the order's earlier swaps, which keep a refund screen each. The caller
     * has the order from open(), so it is this visitor's own.
     *
     * @return array{resume: array{payment_hash: string, rail: 'swap'|'lightning'}|null, refundable: list<string>}
     */
    public function returning(string $reference): array
    {
        $attempts = new SqlPaymentRepository($this->db);
        $resume = ReturnAttempts::resumableAttempt($attempts, $reference);
        return ['resume' => $resume, 'refundable' => ReturnAttempts::refundableSwapAttempts($attempts, $reference, $resume['payment_hash'] ?? null)];
    }

    /** @return Order|null */
    public function find(string $reference): ?array
    {
        return $this->one('SELECT * FROM openreceive_orders WHERE reference = ?', [$reference]);
    }

    /** Whether this visitor made the order, or opened it with its link. */
    public function belongsTo(string $reference, string $browser, ?string $username): bool
    {
        return $this->one(
            'SELECT o.id FROM openreceive_orders o LEFT JOIN openreceive_browsers b ON b.order_id = o.id AND b.browser = ? WHERE o.reference = ? AND (b.browser IS NOT NULL OR (o.username IS NOT NULL AND o.username = ?))',
            [$browser, $reference, $username],
        ) !== null;
    }

    /**
     * A visitor's orders, paid ones first, then the newest.
     *
     * @return list<Order>
     */
    public function visitors(string $browser, ?string $username, ?string $offer = null): array
    {
        /** @var list<Order> $rows */
        $rows = $this->db->query(
            'SELECT o.* FROM openreceive_orders o WHERE (o.id IN (SELECT order_id FROM openreceive_browsers WHERE browser = ?) OR (o.username IS NOT NULL AND o.username = ?))'
            . ($offer === null ? '' : ' AND o.offer = ?') . " ORDER BY CASE o.status WHEN 'paid' THEN 0 ELSE 1 END, o.id DESC",
            $offer === null ? [$browser, $username] : [$browser, $username, $offer],
        );
        return $rows;
    }

    /**
     * Opens a paid order in another browser through its link.
     *
     * @return Order|null the order, or null for an unknown link or one used in too many browsers
     */
    public function restore(string $token, string $browser): ?array
    {
        return $this->db->transaction(function () use ($token, $browser): ?array {
            $order = $this->one('SELECT * FROM openreceive_orders WHERE token = ? AND status = ?', [$token, self::PAID]);
            if ($order === null) {
                return null;
            }
            $others = (int) ($this->db->query('SELECT COUNT(*) AS n FROM openreceive_browsers WHERE order_id = ? AND browser <> ?', [(int) $order['id'], $browser])[0]['n'] ?? 0);
            if ($others >= self::MAX_BROWSERS) {
                return null;
            }
            $this->admit((int) $order['id'], $browser);
            return $order;
        });
    }

    /** Marks the order paid, inside the settlement's transaction. */
    public function markPaid(string $reference, string $paymentHash, int $paidAt): void
    {
        $changed = $this->db->execute(
            'UPDATE openreceive_orders SET status = ?, paid_at = ?, payment_hash = ? WHERE reference = ? AND status = ?',
            [self::PAID, $paidAt, $paymentHash, $reference, self::AWAITING],
        );
        if ($changed === 0 && $this->find($reference) === null) {
            throw new \RuntimeException("Order {$reference} is missing; its payment {$paymentHash} is settled in the wallet.");
        }
    }

    /**
     * The site's newest orders.
     *
     * @return list<Order>
     */
    public function latest(int $limit, ?string $status = null): array
    {
        /** @var list<Order> $rows */
        $rows = $this->db->query(
            'SELECT * FROM openreceive_orders' . ($status === null ? '' : ' WHERE status = ?') . ' ORDER BY COALESCE(paid_at, created_at) DESC, id DESC LIMIT ?',
            $status === null ? [$limit] : [$status, $limit],
        );
        return $rows;
    }

    private function admit(int $order, string $browser): void
    {
        if ($browser !== '') {
            $this->db->execute('INSERT OR IGNORE INTO openreceive_browsers (browser, order_id) VALUES (?, ?)', [$browser, $order]);
        }
    }

    /**
     * @param list<mixed> $params
     * @return Order|null
     */
    private function one(string $sql, array $params): ?array
    {
        /** @var Order|null $row */
        $row = $this->db->query($sql . ' LIMIT 1', $params)[0] ?? null;
        return $row;
    }
}
