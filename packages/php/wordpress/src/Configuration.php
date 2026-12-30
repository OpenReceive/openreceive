<?php
declare(strict_types=1);
namespace OpenReceive\WP;
defined('ABSPATH') || exit;

use OpenReceive\Nwc\Errors;
use OpenReceive\Nwc\NwcRequestError;
use OpenReceive\Nwc\WalletUnavailableError;

/** The admin form and CLI share the same validate-before-save path. */
final class Configuration
{
    public static function save(array $settings): void
    {
        $env = Secrets::environment($settings);
        if (($settings['enabled'] ?? 'no') === 'yes' || $env['NWC_URI'] !== '') {
            Plugin::service($settings);
        }
        update_option('woocommerce_openreceive_settings', $settings, false);
        Plugin::resetEngine();
    }

    public static function withSecret(array $settings, string $field, string $value): array
    {
        if (!isset(Secrets::FIELDS[$field])) { throw new \InvalidArgumentException('Unknown credential field.'); }
        if (defined('OPENRECEIVE_' . Secrets::FIELDS[$field])) {
            throw new \RuntimeException(esc_html(Secrets::FIELDS[$field]) . ' is controlled by wp-config.php; update that server configuration instead.');
        }
        $value = trim($value);
        if ($value === '') { throw new \InvalidArgumentException('No credential was read from stdin. Existing settings were preserved.'); }
        $settings[$field] = Secrets::encrypt($value);
        return $settings;
    }

    public static function errorMessage(\Throwable $error, array $values = []): string
    {
        try { $values = [...$values, ...array_values(Secrets::environment())]; } catch (\Throwable) { /* Decryption errors have no credential text. */ }
        $message = $error->getMessage();
        foreach ($values as $value) {
            if (is_string($value) && strlen($value) > 4) { $message = str_replace($value, '[REDACTED]', $message); }
        }
        return Errors::redactErrorText($message);
    }

    /**
     * The notice for a settings save that failed. A wallet that answered with
     * a refusal is quoted: its message and code are the reason, and saving
     * again gets the same answer unless the code is a passing one (rate
     * limit, timeout). A relay that did not answer in time says nothing about
     * the codes, so that notice asks for another try instead of blaming them.
     * Any other failure gets $cause and the redacted reason.
     */
    public static function saveFailure(\Throwable $error, array $values, string $cause): string
    {
        for ($reason = $error; $reason !== null; $reason = $reason->getPrevious()) {
            if ($reason instanceof NwcRequestError) {
                $answer = sprintf(
                    /* translators: 1: the wallet's own error message, 2: the wallet's error code */
                    __('OpenReceive settings were not saved: the wallet refused the request. It answered "%1$s" (%2$s).', 'openreceive'),
                    self::errorMessage($reason, $values),
                    $reason->errorCode(),
                );
                return Errors::normalizeWalletError($reason)['retryable']
                    ? $answer . ' ' . __('Wait a minute, then press Save again.', 'openreceive')
                    : $answer . ' ' . __('Saving again will get the same answer.', 'openreceive');
            }
            if ($reason instanceof WalletUnavailableError) {
                return __('OpenReceive settings were not saved: the wallet\'s relay did not answer in time. Your codes were not checked. Press Save again.', 'openreceive');
            }
        }
        return $cause . ' ' . self::errorMessage($error, $values);
    }

    /**
     * For the settings page: which saved codes can no longer be read, in the
     * merchant's words, or null when every saved code can.
     */
    public static function unreadableNotice(array $settings): ?string
    {
        $unreadable = Secrets::unreadable($settings);
        if ($unreadable === []) { return null; }
        $labels = ['NWC_URI' => __('NWC code', 'openreceive'), 'LSC_URI_PRIMARY' => __('Lightning Swap Connect code', 'openreceive'), 'LSC_URI_BACKUP' => __('Backup Lightning Swap Connect code', 'openreceive')];
        return sprintf(
            /* translators: %s: the names of the saved codes, such as "NWC code". */
            __('OpenReceive can no longer read what was saved here: %s. This site\'s WordPress keys (the salts in wp-config.php) changed after it was saved. Enter it again below and save. Checkout does not offer OpenReceive without the NWC code.', 'openreceive'),
            implode(', ', array_map(static fn (string $name): string => $labels[$name], $unreadable))
        );
    }

    /** The merchant's own checkout title, or '' when the setting is empty or holds a default. */
    public static function customTitle(array $settings): string
    {
        $title = (string) ($settings['title'] ?? '');
        // Until 0.4.23 the Title field was saved with a default ("Bitcoin & crypto"
        // until 0.4.17); a saved default is still a default, not a custom title.
        return in_array($title, ['Bitcoin Lightning (OpenReceive)', 'Bitcoin & crypto (OpenReceive)', 'Bitcoin & stablecoins (OpenReceive)'], true) ? '' : $title;
    }

    public static function title(array $settings): string
    {
        $title = self::customTitle($settings);
        if ($title !== '') { return $title; }
        try {
            $env = Secrets::environment($settings);
            if ($env['LSC_URI_PRIMARY'] !== '' || $env['LSC_URI_BACKUP'] !== '') { return __('Bitcoin & stablecoins (OpenReceive)', 'openreceive'); }
        } catch (\Throwable) { /* Doctor reports invalid settings. */ }
        return __('Bitcoin Lightning (OpenReceive)', 'openreceive');
    }
}
