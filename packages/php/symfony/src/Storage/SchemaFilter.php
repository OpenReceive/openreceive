<?php

declare(strict_types=1);

namespace OpenReceive\Symfony\Storage;

use Doctrine\DBAL\Schema\AbstractAsset;

/**
 * Hides the engine's two tables from Doctrine's schema tools, so
 * `doctrine:migrations:diff` and `doctrine:schema:update` never generate a
 * DROP for tables the ORM does not map. The library owns their DDL.
 */
final class SchemaFilter
{
    /** @param list<string> $tables */
    public function __construct(private readonly array $tables)
    {
    }

    /** @param string|AbstractAsset<*> $asset */
    public function __invoke(string|AbstractAsset $asset): bool
    {
        $name = $asset instanceof AbstractAsset ? $asset->getName() : $asset;
        $name = strtolower((string) preg_replace('/^.*\./', '', $name));
        return !in_array($name, $this->tables, true);
    }
}
