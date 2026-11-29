# The PHP the starter shop runs on in the end-to-end run: the starter's own
# Dockerfile minus its Packagist install and release download (run.sh installs
# the bundle and the engine from this checkout instead), plus git for Composer.
FROM php:8.3-cli

RUN apt-get update && apt-get install -y --no-install-recommends libgmp-dev unzip git \
    && docker-php-ext-install gmp \
    && rm -rf /var/lib/apt/lists/*
COPY --from=composer:2 /usr/bin/composer /usr/bin/composer

WORKDIR /work/shop
