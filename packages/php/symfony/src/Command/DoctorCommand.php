<?php

declare(strict_types=1);

namespace OpenReceive\Symfony\Command;

use OpenReceive\Host;
use OpenReceive\Server\Doctor;
use OpenReceive\Server\Service;
use OpenReceive\Symfony\EngineFactory;
use OpenReceive\Symfony\MissingHost;
use OpenReceive\Symfony\Routing\OpenReceiveRouteLoader;
use Symfony\Component\Console\Attribute\AsCommand;
use Symfony\Component\Console\Command\Command;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Input\InputOption;
use Symfony\Component\Console\Output\OutputInterface;
use Symfony\Component\Routing\RouterInterface;

/**
 * `bin/console openreceive:doctor`: every credential as set/unset, the host
 * service and which of its hooks are still the generated placeholders, the
 * route mount, and the receive-only wallet preflight. PRESENCE ONLY: no value
 * is ever printed.
 */
#[AsCommand(name: 'openreceive:doctor', description: "Report OpenReceive's install state: credentials (set/unset only), host hooks, route mount, wallet preflight")]
final class DoctorCommand extends Command
{
    public function __construct(private readonly EngineFactory $factory, private readonly ?RouterInterface $router = null)
    {
        parent::__construct();
    }

    protected function configure(): void
    {
        $this->addOption('no-wallet', null, InputOption::VALUE_NONE, 'Skip the wallet preflight (no network)');
    }

    protected function execute(InputInterface $input, OutputInterface $output): int
    {
        $host = null;
        try {
            $candidate = $this->factory->host();
            $host = $candidate instanceof MissingHost ? null : $candidate;
        } catch (\Throwable) {
            $host = null;
        }
        $mountedAt = $this->router?->getRouteCollection()->get(OpenReceiveRouteLoader::ROUTE_NAME) !== null
            ? $this->factory->prefix()
            : null;
        $walletCheck = $input->getOption('no-wallet') ? null : fn (): Service => $this->factory->service();

        foreach (self::render(Doctor::report($this->factory->environment(), $host, $walletCheck, $mountedAt), $host) as $line) {
            $output->writeln($line, OutputInterface::OUTPUT_RAW);
        }
        return Command::SUCCESS;
    }

    /**
     * @param list<string> $lines
     * @return list<string>
     */
    public static function render(array $lines, ?Host $host): array
    {
        return array_map(static function (string $line) use ($host): string {
            if ($host === null && str_starts_with($line, '  host:')) {
                return '  host:             NOT CONFIGURED — run `bin/console openreceive:install`, then point openreceive.host at your class';
            }
            if (str_starts_with($line, '  engine mounted:   unknown')) {
                return '  engine mounted:   no — add config/routes/openreceive.yaml with `openreceive: { resource: ., type: openreceive }`';
            }
            if (str_starts_with($line, 'Agent skills: optional')) {
                return 'Agent skills: optional, not part of setup — later, `bin/console openreceive:skills` gives your agent OpenReceive\'s skills';
            }
            return $line;
        }, $lines);
    }
}
