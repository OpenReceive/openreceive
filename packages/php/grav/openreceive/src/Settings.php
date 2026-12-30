<?php

declare(strict_types=1);

namespace OpenReceiveGrav;

use Grav\Common\Grav;
use RocketTheme\Toolbox\File\YamlFile;

/** Writes the plugin's settings file, user/config/plugins/openreceive.yaml, for the command line. */
final class Settings
{
    /** Saves one code. A wallet code is saved only after the wallet answered as receive-only, a swap code only when it reads as one. */
    public static function save(string $key, string $code): string
    {
        if (!isset(Runtime::SECRET_KEYS[$key]) || $code === '') {
            throw new \InvalidArgumentException('There is no such code to save.');
        }
        if ($key === 'nwc_uri') {
            Runtime::checkWalletCode($code);
        } else {
            Runtime::checkSwapCode($code);
        }
        $grav = Grav::instance();
        $file = YamlFile::instance((string) $grav['locator']->findResource('config://plugins/openreceive.yaml', true, true));
        $settings = (array) $file->content();
        $settings[$key] = $code;
        $file->save($settings);
        $file->free();
        $grav['config']->set('plugins.openreceive.' . $key, $code);
        $grav['cache']->clearCache('standard');
        return $file->filename();
    }
}
