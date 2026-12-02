<?php

declare(strict_types=1);

namespace OpenReceive\Server;

use OpenReceive\Nwc\CodedError;
use OpenReceive\Nwc\Errors;
use OpenReceive\Server\Errors\WalletPreflightError;
use OpenReceive\Support\SharedCache;
use Psr\Http\Message\ResponseFactoryInterface;
use Psr\Http\Message\ResponseInterface;
use Psr\Log\LoggerInterface;

/**
 * The framework bindings' boot-time wallet check, split by what the failure
 * means. A definitive answer (a spend-capable wallet, a wallet that cannot
 * receive, a bad or missing code) still throws, so a deploy with the wrong
 * code stops. A relay or wallet that did not answer is not an answer: PHP
 * boots the app on every request, and one relay blip with a cold wallet-info
 * cache must not turn every page of the site into a 500. That failure is
 * logged, the check stands off for STAND_OFF_SECONDS so pages do not each
 * wait out the relay timeout, and the OpenReceive routes answer a retryable
 * 503 (`unavailableResponse`) until the wallet answers again.
 */
final class EagerPreflight
{
    public const STAND_OFF_SECONDS = 60;
    public const STAND_OFF_KEY = 'openreceive:eager_preflight:stand_off';
    public const UNAVAILABLE_MESSAGE = 'The wallet could not be reached. Please try again shortly.';

    /**
     * Run the check (`$build` builds the Service, which runs the preflight).
     * Returns false when a transient failure was logged instead of thrown, or
     * when an earlier one is still standing off.
     *
     * @param callable(): mixed $build
     */
    public static function run(callable $build, ?LoggerInterface $logger = null, ?SharedCache $cache = null): bool
    {
        try {
            if ($cache?->get(self::STAND_OFF_KEY) !== null) {
                return false;
            }
        } catch (\Throwable) {
            // A cache failure is a miss.
        }
        try {
            $build();
            return true;
        } catch (\Throwable $e) {
            if (!self::isTransient($e)) {
                throw $e;
            }
            self::logTransient($e, $logger);
            try {
                $cache?->set(self::STAND_OFF_KEY, (string) time(), self::STAND_OFF_SECONDS);
            } catch (\Throwable) {
                // Without the cache every page tries again; still never a 500.
            }
            return false;
        }
    }

    /**
     * Whether a failure to build the Service is the wallet or relay not
     * answering (retry later) rather than an answer that refuses it.
     */
    public static function isTransient(\Throwable $error): bool
    {
        if (!$error instanceof WalletPreflightError) {
            return false;
        }
        // No cause: the wallet answered and the answer was refused.
        $cause = $error->getPrevious();
        if ($cause === null) {
            return false;
        }
        // A wallet's coded reply is transient only when its code is (RATE_LIMITED, TIMEOUT, …);
        // an uncoded failure is the read itself breaking (socket, relay, decode).
        return !$cause instanceof CodedError || Errors::normalizeWalletError($cause)['retryable'];
    }

    public static function logTransient(\Throwable $error, ?LoggerInterface $logger): void
    {
        $logger?->error(
            'openreceive.preflight.unavailable: The wallet preflight could not reach the wallet; OpenReceive routes answer 503 until it does. '
            . Errors::redactErrorText($error->getMessage()),
        );
    }

    /** The retryable 503 an OpenReceive route answers while the wallet cannot be reached, in the shared error contract. */
    public static function unavailableResponse(ResponseFactoryInterface $responses): ResponseInterface
    {
        $bytes = random_bytes(16);
        $bytes[6] = chr((ord($bytes[6]) & 0x0f) | 0x40);
        $bytes[8] = chr((ord($bytes[8]) & 0x3f) | 0x80);
        $requestId = 'req_' . vsprintf('%s%s-%s-%s-%s-%s%s%s', str_split(bin2hex($bytes), 4));
        $response = $responses->createResponse(503)
            ->withHeader('content-type', 'application/json; charset=utf-8')
            ->withHeader('x-request-id', $requestId);
        $response->getBody()->write(json_encode(
            ['code' => 'WALLET_UNAVAILABLE', 'message' => self::UNAVAILABLE_MESSAGE, 'retryable' => true, 'request_id' => $requestId],
            JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES,
        ));
        return $response;
    }
}
