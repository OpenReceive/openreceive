<?php

declare(strict_types=1);

namespace OpenReceive\Shopware\OpenReceive;

use OpenReceive\Nwc\Errors;
use OpenReceive\Swap\LscUri;

/**
 * Every write of a code setting passes here, whatever wrote it (the
 * plugin's config page, `system:config:set`, `openreceive:configure`): a
 * new NWC code is saved only after its wallet answered as receive-only, and
 * every code is sealed before Shopware stores it. A value that is sealed
 * already (the config page sends the stored value back unchanged) must open
 * under this shop's APP_SECRET.
 */
final class CodeGuard
{
    /**
     * @var \Closure(string): void
     */
    private readonly \Closure $proveReceiveOnly;

    /**
     * @param callable(string): void $proveReceiveOnly throws unless the code's wallet answers as receive-only
     */
    public function __construct(private readonly string $appSecret, callable $proveReceiveOnly)
    {
        $this->proveReceiveOnly = \Closure::fromCallable($proveReceiveOnly);
    }

    /**
     * The plugin's guard: a new wallet code must pass the runtime's receive-only check.
     */
    public static function forRuntime(string $appSecret, Runtime $runtime): self
    {
        return new self($appSecret, $runtime->proveReceiveOnly(...));
    }

    public static function guards(string $key): bool
    {
        return isset(Settings::CODES[$key]);
    }

    /**
     * The value Shopware stores instead of the one written.
     *
     * @param array<string, mixed>|bool|float|int|string|null $value
     */
    public function store(string $key, array|bool|float|int|string|null $value, ?string $salesChannelId): ?string
    {
        if (!self::guards($key)) {
            throw new \InvalidArgumentException("{$key} is not an OpenReceive code setting.");
        }
        $code = is_string($value) ? trim($value) : '';
        if ($value !== null && !is_string($value)) {
            throw new CodeRejected('A code is text.');
        }
        if ($code === '') {
            return null;
        }
        if ($salesChannelId !== null) {
            throw new CodeRejected('OpenReceive\'s codes hold for every sales channel. Save them under "All Sales Channels".');
        }
        if (Codes::isSealed($code)) {
            if (Codes::open($code, $this->appSecret) === null) {
                throw new CodeRejected('The saved code cannot be read with this shop\'s APP_SECRET. Paste the code again.');
            }

            return $code;
        }
        $name = Settings::CODES[$key];
        try {
            if ($name === 'NWC_URI') {
                ($this->proveReceiveOnly)($code);
            } else {
                LscUri::parse($code);
            }
        } catch (\Throwable $error) {
            $message = str_replace($code, '[REDACTED]', $error->getMessage());
            throw new CodeRejected("Nothing was saved: {$name} was refused. " . Errors::redactErrorText($message));
        }

        return Codes::seal($code, $this->appSecret);
    }
}
