<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

namespace OpenReceive\Payment\Setup\Patch\Data;

use Magento\Framework\Setup\ModuleDataSetupInterface;
use Magento\Framework\Setup\Patch\DataPatchInterface;
use OpenReceive\Magento\Vendor\OpenReceive\Storage\PaymentsSchema;

/**
 * The engine's schema_version row in openreceive_meta, which db_schema.xml
 * cannot hold. It is the engine's own statement, INSERT IGNORE, so a row
 * already there stays.
 */
class StampSchemaVersion implements DataPatchInterface
{
    /** @var ModuleDataSetupInterface */
    private ModuleDataSetupInterface $setup;

    /**
     * @param ModuleDataSetupInterface $setup
     */
    public function __construct(ModuleDataSetupInterface $setup)
    {
        $this->setup = $setup;
    }

    /**
     * Inserts the row.
     *
     * @return $this
     */
    public function apply()
    {
        $connection = $this->setup->getConnection();
        $statements = PaymentsSchema::statements(
            'mysql',
            $this->setup->getTable(PaymentsSchema::DEFAULT_TABLE),
            $this->setup->getTable(PaymentsSchema::DEFAULT_META_TABLE)
        );
        foreach ($statements as $statement) {
            if (str_starts_with($statement, 'INSERT')) {
                $connection->query($statement);
            }
        }
        return $this;
    }

    /**
     * @inheritDoc
     */
    public static function getDependencies()
    {
        return [];
    }

    /**
     * @inheritDoc
     */
    public function getAliases()
    {
        return [];
    }
}
