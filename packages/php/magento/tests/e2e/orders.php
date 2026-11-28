<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

// What Magento itself does to orders, for run.sh, which pipes this to php
// inside the Magento container. MODE=cleanup runs Magento's pending-order
// cleanup cron job (with the module's plugin around it); MODE=cancel with
// ORDER=<entity id> cancels an order the way the admin's Cancel button does.
require '/var/www/magento/app/bootstrap.php';

$bootstrap = \Magento\Framework\App\Bootstrap::create(BP, $_SERVER);
$objects = $bootstrap->getObjectManager();
$objects->get(\Magento\Framework\App\State::class)->setAreaCode(\Magento\Framework\App\Area::AREA_CRONTAB);
if (getenv('MODE') === 'cleanup') {
    $objects->get(\Magento\Sales\Model\CronJob\CleanExpiredOrders::class)->execute();
} elseif (getenv('MODE') === 'cancel') {
    $objects->get(\Magento\Sales\Api\OrderManagementInterface::class)->cancel((int) getenv('ORDER'));
} else {
    fwrite(STDERR, "Set MODE to cleanup or cancel.\n");
    exit(2);
}
