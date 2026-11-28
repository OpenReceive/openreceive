<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

// The run's one product, a simple one in stock, saved through Magento's own
// product repository. run.sh pipes this to php inside the Magento container.
require '/var/www/magento/app/bootstrap.php';

$bootstrap = \Magento\Framework\App\Bootstrap::create(BP, $_SERVER);
$objects = $bootstrap->getObjectManager();
$objects->get(\Magento\Framework\App\State::class)->setAreaCode(\Magento\Framework\App\Area::AREA_ADMINHTML);

$product = $objects->create(\Magento\Catalog\Api\Data\ProductInterfaceFactory::class)->create();
$product->setSku('OR-E2E-1');
$product->setName('OpenReceive test product');
$product->setAttributeSetId(4);
$product->setPrice(12.5);
$product->setStatus(\Magento\Catalog\Model\Product\Attribute\Source\Status::STATUS_ENABLED);
$product->setVisibility(\Magento\Catalog\Model\Product\Visibility::VISIBILITY_BOTH);
$product->setTypeId(\Magento\Catalog\Model\Product\Type::TYPE_SIMPLE);
$product->setWeight(1);
$product->setWebsiteIds([1]);
$product->setStockData(['qty' => 100, 'is_in_stock' => 1, 'use_config_manage_stock' => 1]);
$saved = $objects->get(\Magento\Catalog\Api\ProductRepositoryInterface::class)->save($product);
fwrite(STDOUT, 'Product ' . $saved->getSku() . ' (id ' . $saved->getId() . ')' . PHP_EOL);
