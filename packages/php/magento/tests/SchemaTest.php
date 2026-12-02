<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

namespace OpenReceive\Payment\Tests;

use OpenReceive\Magento\Vendor\OpenReceive\Storage\PaymentsSchema;
use PHPUnit\Framework\TestCase;

/**
 * etc/db_schema.xml declares the engine's two tables through Magento's own
 * declarative schema. It must say what PaymentsSchema::statements('mysql')
 * says: the same columns in the same order, types, lengths, nullability,
 * defaults, primary keys, unique keys and index columns. Two things Magento's
 * schema cannot say are the known differences: DATETIME(6) is DATETIME
 * (the engine writes whole seconds), and there are no CHECK constraints (the
 * engine validates each status and payment hash before it writes).
 */
class SchemaTest extends TestCase
{
    /**
     * The engine's MySQL DDL for both tables, parsed.
     *
     * @return array<string, array{columns: array<string, array<string, mixed>>, primary: list<string>, unique: list<list<string>>, indexes: list<list<string>>, checks: int}>
     */
    private static function engine(): array
    {
        $tables = [];
        foreach (PaymentsSchema::statements('mysql') as $statement) {
            if (!preg_match('/\ACREATE TABLE IF NOT EXISTS (\w+) \(\n(.*)\n\)\z/s', $statement, $match)) {
                continue;
            }
            $table = ['columns' => [], 'primary' => [], 'unique' => [], 'indexes' => [], 'checks' => 0];
            foreach (explode("\n", $match[2]) as $line) {
                $line = rtrim(trim($line), ',');
                if (preg_match('/\AUNIQUE KEY \w+ \(([^)]+)\)\z/', $line, $m)) {
                    $table['unique'][] = array_map('trim', explode(',', $m[1]));
                } elseif (preg_match('/\AKEY \w+ \(([^)]+)\)\z/', $line, $m)) {
                    $table['indexes'][] = array_map('trim', explode(',', $m[1]));
                } elseif (str_starts_with($line, 'CONSTRAINT ') && str_contains($line, ' CHECK ')) {
                    $table['checks']++;
                } elseif (preg_match('/\A`?(\w+)`? (BIGINT|VARCHAR\((\d+)\)|MEDIUMTEXT|TEXT|DATETIME\(6\))(.*)\z/', $line, $m)) {
                    $rest = $m[4];
                    $type = strtolower(preg_replace('/\(.*\z/', '', $m[2]));
                    $table['columns'][$m[1]] = [
                        'type' => $type,
                        'length' => $m[3] === '' ? null : (int) $m[3],
                        'nullable' => !str_contains($rest, 'NOT NULL'),
                        'default' => preg_match("/DEFAULT '?([^' ]+)'?/", $rest, $d) ? $d[1] : null,
                        'identity' => str_contains($rest, 'AUTO_INCREMENT'),
                    ];
                    if (str_contains($rest, 'PRIMARY KEY')) {
                        $table['primary'] = [$m[1]];
                    }
                } else {
                    self::fail('Unparsed engine DDL line: ' . $line);
                }
            }
            $tables[$match[1]] = $table;
        }
        return $tables;
    }

    /**
     * etc/db_schema.xml, parsed the same way.
     *
     * @return array<string, array{columns: array<string, array<string, mixed>>, primary: list<string>, unique: list<list<string>>, indexes: list<list<string>>}>
     */
    private static function declared(): array
    {
        $xml = simplexml_load_file(dirname(__DIR__) . '/etc/db_schema.xml');
        self::assertNotFalse($xml);
        $tables = [];
        foreach ($xml->table as $node) {
            $table = ['columns' => [], 'primary' => [], 'unique' => [], 'indexes' => []];
            foreach ($node->column as $column) {
                $attributes = $column->attributes('http://www.w3.org/2001/XMLSchema-instance');
                $plain = $column->attributes();
                $table['columns'][(string) $plain['name']] = [
                    'type' => (string) $attributes['type'],
                    'length' => isset($plain['length']) ? (int) $plain['length'] : null,
                    'nullable' => (string) ($plain['nullable'] ?? 'true') === 'true',
                    'default' => isset($plain['default']) ? (string) $plain['default'] : null,
                    'identity' => (string) ($plain['identity'] ?? 'false') === 'true',
                ];
                if (isset($plain['unsigned'])) {
                    self::assertSame('false', (string) $plain['unsigned'], 'The engine\'s integers are signed.');
                }
            }
            foreach ($node->constraint as $constraint) {
                $columns = [];
                foreach ($constraint->column as $column) {
                    $columns[] = (string) $column['name'];
                }
                $type = (string) $constraint->attributes('http://www.w3.org/2001/XMLSchema-instance')['type'];
                if ($type === 'primary') {
                    $table['primary'] = $columns;
                } else {
                    self::assertSame('unique', $type);
                    $table['unique'][] = $columns;
                }
            }
            foreach ($node->index as $index) {
                $columns = [];
                foreach ($index->column as $column) {
                    $columns[] = (string) $column['name'];
                }
                $table['indexes'][] = $columns;
            }
            $tables[(string) $node['name']] = $table;
        }
        return $tables;
    }

    public function testTheDeclaredTablesAreTheEnginesTables(): void
    {
        $engine = self::engine();
        $declared = self::declared();
        $this->assertSame([PaymentsSchema::DEFAULT_TABLE, PaymentsSchema::DEFAULT_META_TABLE], array_keys($engine));
        $this->assertSame(array_keys($engine), array_keys($declared));

        foreach ($engine as $name => $table) {
            $this->assertSame(array_keys($table['columns']), array_keys($declared[$name]['columns']), "{$name}: columns and their order");
            foreach ($table['columns'] as $column => $definition) {
                // DATETIME(6) parsed as datetime: Magento's datetime has no fractional seconds.
                $this->assertSame($definition, $declared[$name]['columns'][$column], "{$name}.{$column}");
            }
            $this->assertSame($table['primary'], $declared[$name]['primary'], "{$name}: primary key");
            $this->assertSame($table['unique'], $declared[$name]['unique'], "{$name}: unique keys");
            $this->assertSame($table['indexes'], $declared[$name]['indexes'], "{$name}: indexes");
        }
        // The known difference: the engine's two CHECK constraints are not in Magento's schema.
        $this->assertSame(2, $engine[PaymentsSchema::DEFAULT_TABLE]['checks']);
        $this->assertSame(0, $engine[PaymentsSchema::DEFAULT_META_TABLE]['checks']);
    }

    public function testTheWhitelistNamesEveryDeclaredColumnAndKey(): void
    {
        $whitelist = json_decode((string) file_get_contents(dirname(__DIR__) . '/etc/db_schema_whitelist.json'), true);
        $this->assertIsArray($whitelist);
        $xml = simplexml_load_file(dirname(__DIR__) . '/etc/db_schema.xml');
        $this->assertNotFalse($xml);
        $expected = [];
        foreach ($xml->table as $node) {
            $table = ['column' => []];
            foreach ($node->column as $column) {
                $table['column'][(string) $column['name']] = true;
            }
            foreach ($node->index as $index) {
                $table['index'][(string) $index['referenceId']] = true;
            }
            foreach ($node->constraint as $constraint) {
                $table['constraint'][(string) $constraint['referenceId']] = true;
            }
            $expected[(string) $node['name']] = $table;
        }
        $this->assertEquals($expected, $whitelist);
    }
}
