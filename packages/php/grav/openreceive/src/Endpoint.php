<?php

declare(strict_types=1);

namespace OpenReceiveGrav;

use Grav\Common\Grav;
use Grav\Common\Page\Interfaces\PageInterface;
use Grav\Common\Page\Page;
use Grav\Common\Utils;
use Grav\Framework\Psr7\Response;
use Nyholm\Psr7\ServerRequest;

/**
 * The plugin's routes, under /openreceive:
 *
 *   POST /orders    {page, offer}   an order for this visitor, with the attempts an unpaid one brings back
 *   GET  /orders    ?page=&order=   what this visitor's paid orders open on a page
 *   POST /restore   {token}         opens a paid order in this browser, from its link
 *   GET  /download  ?order=         a paid file
 *
 * The checkout's own routes go to the engine's handler. No answer is cached.
 */
final class Endpoint
{
    /** The largest body the plugin's own routes read; the engine caps its own. */
    private const MAX_BODY = 4096;

    /**
     * @param array<string, string|list<string>> $headers
     * @param array<string, mixed> $query
     * @param array<string, mixed> $server
     */
    public static function handle(string $method, string $path, array $headers, array $query, string $body, array $server): Response
    {
        $requestId = 'req_' . bin2hex(random_bytes(12));
        try {
            return match ("{$method} {$path}") {
                'POST /orders' => self::order(self::input($headers, $body)),
                'POST /restore' => self::restore(self::input($headers, $body)),
                'GET /orders' => self::opened($query),
                'GET /download' => self::download(self::string($query, 'order')),
                default => self::engine($method, $path, $headers, $body, $server),
            };
        } catch (Refusal $refusal) {
            return self::json($refusal->status, ['code' => $refusal->reason, 'message' => $refusal->getMessage(), 'request_id' => $requestId]);
        } catch (\Throwable $error) {
            // The visitor sees a generic answer; the reason goes to Grav's log, without any code.
            (new Logger())->error($requestId . ' ' . $path . ' unavailable: ' . (new \ReflectionClass($error))->getShortName() . ': ' . Runtime::errorMessage($error));
            return self::json(503, ['code' => 'UNAVAILABLE', 'message' => Placeholders::text('ERROR'), 'request_id' => $requestId]);
        }
    }

    /** @param array<string, mixed> $input */
    private static function order(array $input): Response
    {
        $page = Runtime::page(self::string($input, 'page'));
        $offer = $page === null ? null : self::matching($page, self::string($input, 'offer'))[0] ?? null;
        if ($page === null || $offer === null) {
            throw new Refusal(404, 'NOT_FOUND', Placeholders::text('CHANGED'));
        }
        if ($offer->kind === Offer::FILE && Runtime::file($offer->file) === null) {
            throw new \RuntimeException("The file {$offer->file}, sold on " . Runtime::route($page) . ', is not in ' . Runtime::filesFolder() . '.');
        }
        if (!Runtime::ready()) {
            throw new Refusal(503, 'NOT_READY', Placeholders::text('NOT_READY'));
        }
        $order = Runtime::orders()->open($offer, Runtime::route($page), (string) $page->title(), Visitor::remembered(), Visitor::username(), time());
        // An unpaid order this visitor left: the script resumes `resume` and adds a refund screen for each of `refundable`.
        return $order['status'] === Orders::PAID
            ? self::json(200, ['paid' => self::contents($order, $page)])
            : self::json(201, ['reference' => $order['reference']] + Runtime::orders()->returning($order['reference']));
    }

    /**
     * What this visitor's paid orders open on a page: all of it when the page
     * loads, or only the order just paid.
     *
     * @param array<string, mixed> $query
     */
    private static function opened(array $query): Response
    {
        $browser = Visitor::browser();
        $username = Visitor::username();
        $page = Runtime::page(self::string($query, 'page'));
        if ($page === null || ($browser === '' && $username === null)) {
            return self::json(200, ['orders' => []]);
        }
        $reference = self::string($query, 'order');
        $offers = array_map(static fn (Offer $offer): string => $offer->key, Runtime::offers($page));
        $mine = static fn (): array => array_values(array_filter(
            Runtime::orders()->visitors($browser, $username),
            // A button can be paid again and again, so a page opens as if it never was.
            static fn (array $order): bool => $reference !== '' ? $order['reference'] === $reference : $order['kind'] !== Offer::BUTTON && in_array($order['offer'], $offers, true),
        ));
        $orders = $mine();
        if (array_filter($orders, static fn (array $order): bool => $order['status'] === Orders::AWAITING) !== []) {
            // Somebody who paid and left comes back here: look for their payment before answering.
            try {
                Runtime::reconcile();
                $orders = $mine();
            } catch (\Throwable $error) {
                (new Logger())->warning('a pass over the waiting payments failed: ' . Runtime::errorMessage($error));
            }
        }
        $paid = [];
        foreach ($orders as $order) {
            if ($order['status'] === Orders::PAID && !isset($paid[$order['offer']])) {
                $paid[$order['offer']] = self::contents($order, $page);
            }
        }
        if ($paid !== []) {
            Visitor::remembered();
        }
        return self::json(200, ['orders' => array_values($paid)]);
    }

    /** @param array<string, mixed> $input */
    private static function restore(array $input): Response
    {
        $token = self::string($input, 'token');
        $order = preg_match('/\A[0-9a-f]{32}\z/', $token) === 1 ? Runtime::orders()->restore($token, Visitor::remembered()) : null;
        if ($order === null) {
            throw new Refusal(404, 'NOT_FOUND', Placeholders::text('LINK_USED'));
        }
        return self::json(200, ['reference' => $order['reference']]);
    }

    /**
     * What a paid order opens on a page, as the page has it now, so a
     * corrected text or a new edition reaches everybody who paid for it.
     *
     * @param array<string, mixed> $order
     * @return array<string, mixed>
     */
    private static function contents(array $order, PageInterface $page): array
    {
        $offers = self::matching($page, $order['offer']);
        $answer = ['offer' => $order['offer'], 'kind' => $order['kind'], 'reference' => $order['reference']];
        if ($order['kind'] === Offer::BUTTON) {
            return $answer + ['message' => ($offers[0]->thanks ?? '') ?: Placeholders::text('THANKS')];
        }
        $answer += ['token' => $order['token'], 'link_label' => Placeholders::text('COPY_LINK'), 'link_copied' => Placeholders::text('COPIED')];
        if ($order['kind'] === Offer::FILE) {
            return $answer + ['message' => $offers[0]->thanks ?? '', 'download_label' => Placeholders::text('DOWNLOAD', $order['name'])];
        }
        // One payment opens every paywall with its key, each with its own text.
        return $answer + ['html' => array_map(static fn (Offer $offer): string => self::lockedHtml($page, $offer->locked), $offers)];
    }

    /** The locked Markdown as HTML, made the way Grav makes a page's: its images, links, shortcodes and (if the page has it on) Twig. */
    private static function lockedHtml(PageInterface $page, string $markdown): string
    {
        $locked = new Page();
        $locked->init(new \SplFileInfo((string) $page->filePath()), $page->extension());
        $locked->rawMarkdown($markdown);
        // An id of its own, so Grav never caches this as the page.
        $locked->id('openreceive-' . hash('sha256', $page->filePath() . "\n" . $page->modified() . "\n" . $markdown));
        return (string) $locked->content();
    }

    private static function download(string $reference): Response
    {
        $order = $reference !== '' && Runtime::orders()->belongsTo($reference, Visitor::browser(), Visitor::username()) ? Runtime::orders()->find($reference) : null;
        if ($order === null || $order['status'] !== Orders::PAID || $order['kind'] !== Offer::FILE) {
            throw new Refusal(404, 'NOT_FOUND', Placeholders::text('NOT_YOURS'));
        }
        $name = (string) $order['file'];
        $path = Runtime::file($name) ?? throw new \RuntimeException("The paid file {$name} is not in " . Runtime::filesFolder() . '.');
        header('Cache-Control: private, no-store');
        header('X-Content-Type-Options: nosniff');
        // Grav's own download: it streams the file, answers range requests, and ends the request.
        Utils::download($path, true, 0, 8192, ['expires' => 0, 'download_name' => str_replace(['"', "\r", "\n"], '', $name)]);
        exit;
    }

    /** @return list<Offer> the page's offers with this key that can be sold */
    private static function matching(PageInterface $page, string $key): array
    {
        return array_values(array_filter(Runtime::offers($page), static fn (Offer $offer): bool => hash_equals($offer->key, $key) && $offer->sellable()));
    }

    /**
     * The checkout's routes. The engine owns the body cap, the JSON
     * content-type gate, the cross-site refusal and the 404 or 405.
     *
     * @param array<string, string|list<string>> $headers
     * @param array<string, mixed> $server
     */
    private static function engine(string $method, string $path, array $headers, string $body, array $server): Response
    {
        $answer = Runtime::engine()->psr15Handler()->handle(new ServerRequest($method, self::engineUrl($path, $server), $headers, $body, '1.1', $server));
        return new Response($answer->getStatusCode(), $answer->getHeaders() + ['Cache-Control' => ['no-store']], (string) $answer->getBody());
    }

    /**
     * The address the engine sees: the route, with the request's own query
     * (GET /rates?currencies=USD) when it is a plain one.
     *
     * @param array<string, mixed> $server
     */
    public static function engineUrl(string $path, array $server): string
    {
        $query = $server['QUERY_STRING'] ?? '';
        $plain = is_string($query) && preg_match('/\A[A-Za-z0-9_=&,.%+\-]{1,200}\z/', $query) === 1;
        return 'http://localhost' . Runtime::PREFIX . $path . ($plain ? '?' . $query : '');
    }

    /**
     * A body of the plugin's own routes. JSON only, which a form on another
     * site cannot send; the visitor's cookie is SameSite=Lax as well.
     *
     * @param array<string, string|list<string>> $headers
     * @return array<string, mixed>
     */
    private static function input(array $headers, string $body): array
    {
        $headers = array_change_key_case($headers);
        $header = static fn (string $name): string => strtolower(trim(implode(',', (array) ($headers[$name] ?? ''))));
        if ($header('sec-fetch-site') === 'cross-site') {
            throw new Refusal(403, 'FORBIDDEN', 'Cross-site requests are not accepted.');
        }
        if (!str_starts_with($header('content-type'), 'application/json')) {
            throw new Refusal(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send JSON.');
        }
        $input = strlen($body) <= self::MAX_BODY ? json_decode($body, true) : null;
        if (!is_array($input)) {
            throw new Refusal(400, 'INVALID_REQUEST', 'The request is not readable.');
        }
        return $input;
    }

    /** @param array<string, mixed> $values */
    private static function string(array $values, string $name): string
    {
        return is_string($values[$name] ?? null) ? $values[$name] : '';
    }

    /** @param array<string, mixed> $body */
    private static function json(int $status, array $body): Response
    {
        return new Response(
            $status,
            ['Content-Type' => 'application/json', 'Cache-Control' => 'private, no-store', 'X-Content-Type-Options' => 'nosniff'],
            (string) json_encode($body, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE),
        );
    }
}
