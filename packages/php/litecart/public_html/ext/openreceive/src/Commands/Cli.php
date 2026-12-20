<?php

declare(strict_types=1);

namespace OpenReceiveLiteCart\Commands;

use OpenReceiveLiteCart\Requirements;
use OpenReceiveLiteCart\Runtime;

/**
 * The module's commands. A code never travels as an argument, where the
 * shell history and the process list keep it: `configure` reads it from
 * stdin.
 */
final class Cli
{
    private const USAGE = <<<'TEXT'
        Usage: php ext/openreceive/cli.php <command>

          install [--url=https://shop.example/]  Install the module, or finish an update after its files were replaced.
                                       The address is the shop's own, which the command line cannot see by itself
          configure --nwc-uri=-        Save the receive-only wallet code, read from stdin
          configure --lsc-uri-primary=-  Save the swap provider code, read from stdin
          configure --name="…"         Name the payment option
          doctor                       Check the install; prints each code as set or unset, never its value
          test-invoice <order id>      Make a Lightning invoice for an order waiting for its OpenReceive payment
          test-invoice --new [--amount=5.00]  The same, for a new small test order
          reconcile                    Run one pass over the waiting payments
        TEXT;

    /** @param list<string> $arguments */
    public function run(array $arguments): int
    {
        $command = array_shift($arguments) ?? '';
        $options = [];
        $operands = [];
        while ($arguments !== []) {
            $argument = array_shift($arguments);
            if (preg_match('/\A--([a-z][a-z-]*)(?:=(.*))?\z/s', $argument, $match)) {
                // A value may follow its option after a space, too.
                $takesNext = !isset($match[2]) && in_array($match[1], ['nwc-uri', 'lsc-uri-primary', 'name', 'amount', 'url'], true);
                $options[$match[1]] = $takesNext ? (string) array_shift($arguments) : $match[2] ?? '';
            } else {
                $operands[] = $argument;
            }
        }
        $allowed = [
            'install' => [['url'], 0],
            'configure' => [['nwc-uri', 'lsc-uri-primary', 'name'], 0],
            'doctor' => [[], 0],
            'test-invoice' => [['new', 'amount'], 1],
            'reconcile' => [[], 0],
        ];
        if (!isset($allowed[$command])) {
            $asked = in_array($command, ['', 'help', '--help', '-h'], true);
            fwrite($asked ? STDOUT : STDERR, ($asked ? '' : "Unknown command {$command}.\n\n") . self::USAGE . "\n");
            return $asked ? 0 : 1;
        }
        $unknown = array_diff(array_keys($options), $allowed[$command][0]);
        if ($unknown !== [] || count($operands) > $allowed[$command][1]) {
            // An argument may be a code pasted by mistake, so it is not repeated here.
            return self::fail("{$command} got an argument it does not take.\n\n" . self::USAGE);
        }
        $missing = Requirements::missing();
        if ($missing !== [] && $command !== 'doctor') {
            return self::fail('The command line\'s PHP is missing ' . implode(', ', $missing) . '. The web server\'s PHP needs them too.');
        }
        // LiteCart exits on a failure of its own, such as a database it cannot reach.
        $ended = false;
        register_shutdown_function(static function () use (&$ended, $command): void {
            if (!$ended) {
                self::fail("LiteCart stopped before {$command} was done. Its own log says why: " . dirname(__DIR__, 4) . '/logs/errors.log');
                exit(1);
            }
        });
        try {
            self::startShop();
            return match ($command) {
                'install' => $this->install($options['url'] ?? null),
                'configure' => $this->configure($options),
                'doctor' => (new Doctor())->run(),
                'test-invoice' => (new TestInvoice())->run($operands[0] ?? null, isset($options['new']), $options['amount'] ?? '5.00'),
                'reconcile' => $this->reconcile(),
            };
        } catch (\Throwable $error) {
            return self::fail(Runtime::errorMessage($error));
        } finally {
            $ended = true;
        }
    }

    public static function fail(string $message): int
    {
        fwrite(STDERR, $message . "\n");
        return 1;
    }

    /**
     * Loads LiteCart itself, which expects a web request: it reads the
     * visitor's address and browser, starts a session, and builds every link
     * from the request's host. Links use the shop's saved address.
     */
    private static function startShop(): void
    {
        $app = dirname(__DIR__, 4);
        if (!is_file($app . '/includes/config.inc.php')) {
            throw new \RuntimeException("{$app} is not an installed LiteCart shop: it has no includes/config.inc.php.");
        }
        $url = parse_url(Runtime::shopFile()->url() ?: 'http://localhost/');
        $_SERVER = [
            'REQUEST_METHOD' => 'GET',
            'REQUEST_URI' => $url['path'] ?? '/',
            // This machine. LiteCart shows PHP warnings, such as a locale the server
            // lacks, to 127.0.0.1; they belong in its log, not in a command's output.
            'REMOTE_ADDR' => '::1',
            'HTTP_USER_AGENT' => 'OpenReceive command line',
            'HTTP_HOST' => $url['host'] . (isset($url['port']) ? ':' . $url['port'] : ''),
            'SERVER_NAME' => $url['host'],
            'SERVER_PORT' => (string) ($url['port'] ?? ($url['scheme'] === 'https' ? 443 : 80)),
            'SERVER_PROTOCOL' => 'HTTP/1.1',
            // LiteCart's own mark for a command line: its errors go to stderr and its logs.
            'SERVER_SOFTWARE' => 'CLI',
            // LiteCart finds the shop's web path by comparing its folder with this one.
            'DOCUMENT_ROOT' => self::documentRoot($app, $url['path'] ?? '/'),
        ] + ($url['scheme'] === 'https' ? ['HTTPS' => 'on'] : []) + $_SERVER;
        // LiteCart can put a check for browsers before every page.
        $_COOKIE['__challenge'] = 'passed';
        ini_set('session.save_path', sys_get_temp_dir());
        $level = ob_get_level();
        chdir($app);
        require_once $app . '/includes/app_header.inc.php';
        // LiteCart buffers a page; a command's lines go straight out.
        while (ob_get_level() > $level) {
            ob_end_clean();
        }
        session_write_close();
    }

    private static function documentRoot(string $app, string $path): string
    {
        $folder = rtrim($path, '/');
        return $folder !== '' && str_ends_with($app, $folder) ? substr($app, 0, -strlen($folder)) : $app;
    }

    private function install(?string $url): int
    {
        if ($url !== null) {
            Runtime::shopFile()->rememberUrl(str_ends_with($url, '/') ? $url : $url . '/');
        }
        $module = new \ent_module(Runtime::MODULE);
        $installed = !empty($module->data['id']);
        $installed ? Runtime::setUp() : $module->save();
        echo $installed ? 'OpenReceive was already installed; it is now at ' : 'Installed OpenReceive ', Runtime::VERSION, ".\n";
        echo Runtime::ready() ? '' : "Next, save the wallet code: php ext/openreceive/cli.php configure --nwc-uri=- < /path/to/code-file\n";
        return 0;
    }

    /** @param array<string, string> $options */
    private function configure(array $options): int
    {
        $module = new \ent_module(Runtime::MODULE);
        if (empty($module->data['id'])) {
            return self::fail('Install the module first: php ext/openreceive/cli.php install');
        }
        $flags = ['nwc-uri' => 'nwc_uri', 'lsc-uri-primary' => 'lsc_uri_primary'];
        $given = array_intersect_key($options, $flags);
        foreach ($given as $flag => $value) {
            if ($value !== '-') {
                return self::fail("--{$flag} accepts only - (stdin). Never pass a code as a command argument.");
            }
        }
        if (count($given) > 1) {
            return self::fail('Save one code per run: stdin holds one code.');
        }
        $codes = [];
        if ($given !== []) {
            $code = trim((string) stream_get_contents(STDIN));
            if ($code === '') {
                return self::fail('stdin was empty. Pipe the code in, for example: php ext/openreceive/cli.php configure --nwc-uri=- < /path/to/code-file');
            }
            $codes[$flags[array_key_first($given)]] = $code;
        }
        try {
            Runtime::saveCodes($codes);
        } catch (\Throwable $error) {
            return self::fail('Nothing was saved: ' . str_replace(array_values($codes), '[REDACTED]', Runtime::errorMessage($error)));
        }
        if (isset($options['name'])) {
            $module->data['settings']['name'] = trim($options['name']);
            $module->save();
        }
        if (isset($codes['nwc_uri'])) {
            echo "Saved the receive-only wallet code, encrypted. The wallet answered as receive-only.\n";
        } elseif (isset($codes['lsc_uri_primary'])) {
            echo "Saved the swap provider code, encrypted.\n";
        }
        $name = Runtime::paymentName();
        echo Runtime::ready()
            ? "Checkout offers \"{$name}\". Check everything with: php ext/openreceive/cli.php doctor\n"
            : "The payment option \"{$name}\" stays hidden until a wallet code is saved: php ext/openreceive/cli.php configure --nwc-uri=- < /path/to/code-file\n";
        return 0;
    }

    private function reconcile(): int
    {
        try {
            Runtime::reconcile();
        } catch (\Throwable $error) {
            return self::fail('Reconcile failed: ' . Runtime::errorMessage($error));
        }
        echo "Reconcile pass done.\n";
        return 0;
    }
}
