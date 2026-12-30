<?php

declare(strict_types=1);

namespace OpenReceiveLiteCart;

/**
 * The codes on the payment module's settings page. LiteCart would keep
 * whatever is typed there as plain text in its modules table, so a posted
 * code is taken out of the form before LiteCart reads it, checked with the
 * wallet, and kept sealed (Codes).
 *
 * This runs when the module is asked for its settings, and LiteCart asks
 * every time it loads its payment modules: on the settings page, and also on
 * the shop's own checkout pages, where LiteCart has checked nobody's
 * permission and, on its order route, no form token. So nothing here relies
 * on what LiteCart checked before: the signed-in user's permission and the
 * form's token are checked again, by LiteCart's own rules.
 */
final class SettingsPage
{
    private static bool $done = false;

    /** @param (\Closure(array<string, string>): void)|null $save saves the codes; the module's own way when null */
    public static function takePostedCodes(string $module, ?\Closure $save = null): void
    {
        if (self::$done || ($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST' || !isset($_POST['save']) || !is_array($_POST['settings'] ?? null)
            || basename((string) ($_GET['module_id'] ?? '')) !== $module) {
            return;
        }
        self::$done = true;
        $codes = [];
        foreach (array_keys(Runtime::SECRET_KEYS) as $name) {
            $codes[$name] = is_string($_POST['settings'][$name] ?? null) ? $_POST['settings'][$name] : '';
            $_POST['settings'][$name] = '';
        }
        if (($_GET['app'] ?? null) !== 'modules' || !self::mayEditPaymentModules() || !self::formTokenIsValid()) {
            // Not a save LiteCart's settings page lets through: the codes are dropped.
            return;
        }
        try {
            ($save ?? static function (array $codes): void {
                Runtime::shopFile()->rememberUrl((string) \document::link(WS_DIR_APP));
                Runtime::setUp();
                Runtime::saveCodes($codes);
            })($codes);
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

    /**
     * Whether the signed-in backend user may change a payment module's
     * settings, by the rule LiteCart's backend applies to its own pages
     * (admin/index.php): a user with no list of apps is a full
     * administrator; any other needs the Modules app switched on and its
     * payment module settings page on their list.
     */
    public static function mayEditPaymentModules(): bool
    {
        $user = \user::$data;
        if (!is_array($user) || empty($user['id'])) {
            return false;
        }
        $apps = $user['apps'] ?? [];
        if (empty($apps)) {
            return true;
        }
        $modules = is_array($apps) ? ($apps['modules'] ?? null) : null;
        return is_array($modules) && !empty($modules['status']) && is_array($modules['docs'] ?? null) && in_array('edit_payment', $modules['docs'], true);
    }

    /**
     * LiteCart's own check of the form's token, on every route. A LiteCart
     * from before its form tokens, or with them switched off in its security
     * settings, has none to check.
     */
    private static function formTokenIsValid(): bool
    {
        if (!method_exists(\session::class, 'is_valid_csrf_token') || !\settings::get('csrf_protection')) {
            return true;
        }
        return (bool) \session::is_valid_csrf_token($_POST['csrf_token'] ?? $_SERVER['HTTP_X_CSRF_TOKEN'] ?? '');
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
