<?php

declare(strict_types=1);

namespace OpenReceiveThirtyBees\Commands;

use OpenReceiveThirtyBees\Runtime;

/**
 * The module's commands. A code never travels as an argument, where the
 * shell history and the process list keep it: `configure` reads it from
 * stdin.
 */
final class Cli
{
    private const USAGE = <<<'TEXT'
        Usage: php modules/openreceive/cli.php <command>

          install                      Install the module, or finish an update after its files were replaced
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
                $takesNext = !isset($match[2]) && in_array($match[1], ['nwc-uri', 'lsc-uri-primary', 'name', 'amount'], true);
                $options[$match[1]] = $takesNext ? (string) array_shift($arguments) : $match[2] ?? '';
            } else {
                $operands[] = $argument;
            }
        }
        $allowed = [
            'install' => [[], 0],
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
        Runtime::cliContext();
        try {
            return match ($command) {
                'install' => $this->install(),
                'configure' => $this->configure($options),
                'doctor' => (new Doctor())->run(),
                'test-invoice' => (new TestInvoice())->run($operands[0] ?? null, isset($options['new']), $options['amount'] ?? '5.00'),
                'reconcile' => $this->reconcile(),
            };
        } catch (\Throwable $error) {
            return self::fail(Runtime::errorMessage($error));
        }
    }

    public static function fail(string $message): int
    {
        fwrite(STDERR, $message . "\n");
        return 1;
    }

    private function install(): int
    {
        $module = \Module::getInstanceByName(Runtime::MODULE);
        if (!$module instanceof \OpenReceive) {
            return self::fail('thirty bees did not load modules/openreceive. Unzip the release into the shop\'s modules folder first.');
        }
        $installed = (bool) \Module::isInstalled(Runtime::MODULE);
        if (!($installed ? $module->setUp() : $module->install())) {
            return self::fail(($installed ? 'Not updated: ' : 'Not installed: ') . strip_tags(implode(' ', $module->getErrors())));
        }
        if ($installed) {
            \Module::upgradeModuleVersion(Runtime::MODULE, Runtime::VERSION);
        }
        echo $installed ? 'OpenReceive was already installed; it is now at ' : 'Installed OpenReceive ', Runtime::VERSION, ".\n";
        echo Runtime::ready() ? '' : "Next, save the wallet code: php modules/openreceive/cli.php configure --nwc-uri=- < /path/to/code-file\n";
        return 0;
    }

    /** @param array<string, string> $options */
    private function configure(array $options): int
    {
        if (!\Module::isInstalled(Runtime::MODULE)) {
            return self::fail('Install the module first: php modules/openreceive/cli.php install');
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
                return self::fail('stdin was empty. Pipe the code in, for example: php modules/openreceive/cli.php configure --nwc-uri=- < /path/to/code-file');
            }
            $codes[$flags[array_key_first($given)]] = $code;
        }
        try {
            $name = Runtime::saveCodes($codes, $options['name'] ?? null);
        } catch (\Throwable $error) {
            return self::fail('Nothing was saved: ' . Runtime::errorMessage($error));
        }
        if (isset($codes['nwc_uri'])) {
            echo "Saved the receive-only wallet code, encrypted. The wallet answered as receive-only.\n";
        } elseif (isset($codes['lsc_uri_primary'])) {
            echo "Saved the swap provider code, encrypted.\n";
        }
        echo Runtime::ready()
            ? "Checkout offers \"{$name}\". Check everything with: php modules/openreceive/cli.php doctor\n"
            : "The payment option \"{$name}\" stays hidden until a wallet code is saved: php modules/openreceive/cli.php configure --nwc-uri=- < /path/to/code-file\n";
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
