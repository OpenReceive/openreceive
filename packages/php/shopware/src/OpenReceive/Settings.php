<?php

declare(strict_types=1);

namespace OpenReceive\Shopware\OpenReceive;

use Shopware\Core\System\SystemConfig\SystemConfigService;

/**
 * The plugin's settings in Shopware's system configuration (the plugin's
 * config page in the admin, `OpenReceivePayment.config.*`). The codes are
 * stored sealed (Codes) and only after CodeGuard saw the wallet answer as
 * receive-only; they hold for every sales channel.
 */
final class Settings
{
    public const DOMAIN = 'OpenReceivePayment.config.';

    /**
     * The engine's environment name of each code setting.
     */
    public const CODES = [
        self::DOMAIN . 'nwcUri' => 'NWC_URI',
        self::DOMAIN . 'lscUriPrimary' => 'LSC_URI_PRIMARY',
        self::DOMAIN . 'lscUriBackup' => 'LSC_URI_BACKUP',
    ];

    public const NWC_KEY = self::DOMAIN . 'nwcUri';

    public function __construct(
        private readonly SystemConfigService $config,
        private readonly string $appSecret,
    ) {
    }

    /**
     * The saved codes, in plain text, by engine name ('' when unset).
     *
     * @return array<string, string>
     */
    public function codes(): array
    {
        $codes = [];
        foreach (self::CODES as $key => $name) {
            $stored = trim($this->config->getString($key));
            $codes[$name] = $stored === '' ? '' : $this->reveal($name, $stored);
        }

        return $codes;
    }

    public function appSecret(): string
    {
        return $this->appSecret;
    }

    /**
     * Saves one code (in plain text; CodeGuard checks and seals it on its way in), or removes it with ''.
     */
    public function save(string $key, string $plain): void
    {
        if (!isset(self::CODES[$key])) {
            throw new \InvalidArgumentException("{$key} is not an OpenReceive code setting.");
        }
        $plain = trim($plain);
        $this->config->set($key, $plain === '' ? null : $plain);
    }

    /**
     * A stored code in plain text.
     */
    private function reveal(string $name, string $stored): string
    {
        $plain = Codes::open($stored, $this->appSecret);
        if ($plain === null || trim($plain) === '') {
            throw new \RuntimeException("The saved {$name} cannot be read with this shop's APP_SECRET. Save the code again.");
        }

        return trim($plain);
    }
}
