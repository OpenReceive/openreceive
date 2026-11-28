<?php

declare(strict_types=1);

namespace OpenReceive\Symfony\Command;

use OpenReceive\Generated\FulfillmentNote;
use OpenReceive\Storage\PaymentsSchema;
use Symfony\Component\Console\Attribute\AsCommand;
use Symfony\Component\Console\Command\Command;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Input\InputOption;
use Symfony\Component\Console\Output\OutputInterface;
use Symfony\Component\Filesystem\Filesystem;

/**
 * `bin/console openreceive:install`: writes config/packages/openreceive.yaml,
 * config/routes/openreceive.yaml, src/OpenReceive/Host.php (three methods, the
 * two placeholders wired, the generated fulfillment note as comments) and one
 * Doctrine migration for both engine tables. The app runs
 * `doctrine:migrations:migrate` itself: the migration is its own workflow,
 * never a second runner.
 */
#[AsCommand(name: 'openreceive:install', description: 'Scaffold the OpenReceive config, routes, src/OpenReceive/Host.php and the tables migration')]
final class InstallCommand extends Command
{
    public function __construct(private readonly string $projectDir, private readonly Filesystem $files = new Filesystem())
    {
        parent::__construct();
    }

    protected function configure(): void
    {
        $this->addOption('force', null, InputOption::VALUE_NONE, 'Overwrite the config, routes and Host files if they exist');
        $this->addOption('namespace', null, InputOption::VALUE_REQUIRED, "The app's root namespace", 'App');
    }

    protected function execute(InputInterface $input, OutputInterface $output): int
    {
        $force = (bool) $input->getOption('force');
        $namespace = trim((string) $input->getOption('namespace'), '\\');
        $hostClass = $namespace . '\\OpenReceive\\Host';

        $this->write($output, 'config/packages/openreceive.yaml', str_replace('{{ host }}', $hostClass, self::stub('openreceive.yaml.stub')), $force);
        $this->write($output, 'config/routes/openreceive.yaml', self::stub('routes.yaml.stub'), $force);
        $this->write($output, 'src/OpenReceive/Host.php', self::renderHost($namespace), $force);

        $existing = glob($this->projectDir . '/migrations/Version*.php') ?: [];
        $already = array_filter($existing, static fn (string $file): bool => str_contains((string) file_get_contents($file), 'OpenReceive: openreceive_payments'));
        if ($already !== []) {
            $output->writeln(sprintf('  %s <comment>exists</comment>', substr((string) reset($already), strlen($this->projectDir) + 1)));
        } else {
            $class = 'Version' . gmdate('YmdHis');
            $this->write($output, "migrations/{$class}.php", self::renderMigration('DoctrineMigrations', $class), true);
        }

        $output->writeln('');
        $output->writeln('<info>OpenReceive is scaffolded. Next:</info>');
        $output->writeln('  1. bin/console doctrine:migrations:migrate   — creates openreceive_payments and openreceive_meta in your database');
        $output->writeln('  2. NWC_URI=<receive-only NWC code> in .env.local — https://openreceive.org/get_a_nwc_code_to_receive_payments');
        $output->writeln('  3. Fill in src/OpenReceive/Host.php          — authorize, amountFor, onPaid against YOUR order entity');
        $output->writeln('  4. Render <openreceive-checkout reference="{{ order.id }}"> — https://openreceive.org/guides/quickstart-symfony.md');
        $output->writeln('  bin/console openreceive:doctor reports every step as set/unset, and never prints a secret.');
        return Command::SUCCESS;
    }

    /** The Host scaffold, from stubs/Host.php.stub. */
    public static function renderHost(string $appNamespace = 'App'): string
    {
        $note = implode("\n", array_map(
            static fn (string $line): string => $line === '' ? '     *' : '     * ' . $line,
            array_map(static fn (string $line): string => str_replace('{{table}}', PaymentsSchema::DEFAULT_TABLE, $line), FulfillmentNote::TEMPLATE),
        ));
        return str_replace(['{{ namespace }}', '{{ fulfillment_note }}'], [$appNamespace . '\\OpenReceive', $note], self::stub('Host.php.stub'));
    }

    /** The Doctrine migration, from stubs/Migration.php.stub. */
    public static function renderMigration(string $namespace, string $class): string
    {
        return str_replace(['{{ namespace }}', '{{ class }}'], [$namespace, $class], self::stub('Migration.php.stub'));
    }

    private static function stub(string $name): string
    {
        return (string) file_get_contents(__DIR__ . '/../../stubs/' . $name);
    }

    private function write(OutputInterface $output, string $relative, string $contents, bool $force): void
    {
        $path = $this->projectDir . '/' . $relative;
        if ($this->files->exists($path) && !$force) {
            $output->writeln("  {$relative} <comment>exists</comment> (pass --force to overwrite)");
            return;
        }
        $this->files->dumpFile($path, $contents);
        $output->writeln("  {$relative} <info>written</info>");
    }
}
