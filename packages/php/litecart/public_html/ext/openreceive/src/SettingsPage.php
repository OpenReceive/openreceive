<?php

declare(strict_types=1);

namespace OpenReceiveLiteCart;

/**
 * The codes on the payment module's settings page. LiteCart would keep
 * whatever is typed there as plain text in its modules table, so a posted
 * code is taken out of the form before LiteCart reads it, checked with the
 * wallet, and kept sealed (Codes). The page asks for the module's settings
 * before it looks at the form, which is where this runs; by then LiteCart has
 * checked the administrator's sign-in, their permission and the form's token.
 */
final class SettingsPage
{
    private static bool $done = false;

    public static function takePostedCodes(string $module): void
    {
        if (self::$done || ($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST' || !isset($_POST['save']) || !is_array($_POST['settings'] ?? null)
            || basename((string) ($_GET['module_id'] ?? '')) !== $module || empty(\user::$data['id'])) {
            return;
        }
        self::$done = true;
        $codes = [];
        foreach (array_keys(Runtime::SECRET_KEYS) as $name) {
            $codes[$name] = is_string($_POST['settings'][$name] ?? null) ? $_POST['settings'][$name] : '';
            $_POST['settings'][$name] = '';
        }
        try {
            Runtime::shopFile()->rememberUrl((string) \document::link(WS_DIR_APP));
            Runtime::setUp();
            Runtime::saveCodes($codes);
        } catch (\Throwable $error) {
            // Without `save` LiteCart saves nothing and shows the form again, with the codes gone from it.
            unset($_POST['save']);
            $message = Runtime::errorMessage($error);
            foreach ($codes as $code) {
                $message = trim($code) === '' ? $message : str_replace(trim($code), '[REDACTED]', $message);
            }
            \notices::add('errors', 'OpenReceive saved nothing: ' . htmlspecialchars($message, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8'));
        }
    }

    /** @return array{nwc_uri: string, lsc_uri_primary: string, status: string} What the page says under each setting, as HTML. */
    public static function notes(): array
    {
        $notes = ['nwc_uri' => '', 'lsc_uri_primary' => '', 'status' => ''];
        try {
            foreach (Runtime::codes() as $name => $code) {
                $notes[$name] = $code === '' ? '' : '<div><strong>Saved, encrypted.</strong> Leave blank to keep it.</div>';
            }
            if (Runtime::ready() && ($warning = PassStatus::warning(Runtime::lastPass(), time(), Runtime::shopFile()->url())) !== null) {
                $notes['status'] = '<div class="alert alert-warning">' . htmlspecialchars($warning, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8') . '</div>';
            }
        } catch (\Throwable $error) {
            $notes['status'] = '<div class="alert alert-danger">' . htmlspecialchars(Runtime::errorMessage($error), ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8') . '</div>';
        }
        return $notes;
    }
}
