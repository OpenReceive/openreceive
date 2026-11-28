<?php

declare(strict_types=1);

namespace OpenReceive\Symfony;

/**
 * Optional seam for an app (or a plugin built on this bundle) whose codes and
 * currencies live in its own data rather than in the environment: a shop
 * whose admin keeps the NWC code in its encrypted payment settings, say.
 * Define a service named `openreceive.runtime_settings` implementing it.
 *
 * Both methods receive what the bundle would use without it, and return what
 * the engine reads instead. They run when the engine is first built in a
 * process, and for `openreceive:doctor`.
 */
interface RuntimeSettings
{
    /**
     * @param array<string, mixed> $env the process environment with the bundle config's codes laid over it
     * @return array<string, mixed> the environment the engine reads (NWC_URI, LSC_URI_PRIMARY, OPENRECEIVE_*, ...)
     */
    public function environment(array $env): array;

    /**
     * @param list<string> $configured the bundle's price_currencies
     * @return list<string> the fiat currencies GET /openreceive/rates quotes and amountFor may price in
     */
    public function priceCurrencies(array $configured): array;
}
