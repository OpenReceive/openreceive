<?php

declare(strict_types=1);

namespace OpenReceive\Symfony\Command;

use Composer\InstalledVersions;
use Symfony\Component\Console\Attribute\AsCommand;
use Symfony\Component\Console\Command\Command;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Input\InputOption;
use Symfony\Component\Console\Output\OutputInterface;
use Symfony\Component\Filesystem\Filesystem;

#[AsCommand(name: 'openreceive:skills', description: 'Install the bundled OpenReceive agent skills into this project')]
final class SkillsCommand extends Command
{
    protected function configure(): void
    {
        $this->addOption('dir', null, InputOption::VALUE_REQUIRED, 'Destination relative to the current directory', '.agents/skills');
    }

    protected function execute(InputInterface $input, OutputInterface $output): int
    {
        $source = InstalledVersions::getInstallPath('openreceive/openreceive') . '/skills';
        $directory = $input->getOption('dir');
        if (!is_string($directory) || $directory === '') {
            $output->writeln('<error>--dir needs a path.</error>');
            return Command::FAILURE;
        }
        $target = str_starts_with($directory, '/') ? $directory : getcwd() . '/' . $directory;
        $names = ['integrate-openreceive', 'debug-openreceive-payment'];
        foreach ($names as $name) {
            if (!is_file($source . '/' . $name . '/SKILL.md')) {
                $output->writeln("<error>Bundled skill missing: {$name}. Reinstall openreceive/openreceive.</error>");
                return Command::FAILURE;
            }
        }
        $files = new Filesystem();
        $files->mkdir($target);
        $target = (string) realpath($target);
        $source = (string) realpath($source);
        if ($target === $source || str_starts_with($target, $source . '/')) {
            $output->writeln("<error>Choose a skills directory outside the installed package's bundle.</error>");
            return Command::FAILURE;
        }
        foreach ($names as $name) {
            $destination = $target . '/' . $name;
            $files->remove($destination);
            $files->mirror($source . '/' . $name, $destination);
            $output->writeln("Wrote {$destination}");
        }
        $output->writeln('For Claude Code: bin/console openreceive:skills --dir .claude/skills');
        return Command::SUCCESS;
    }
}
