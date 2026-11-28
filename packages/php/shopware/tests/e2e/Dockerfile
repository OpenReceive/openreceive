# The PHP the end-to-end shop runs on: what Shopware 6 needs (gd, intl, zip,
# pdo_mysql, bcmath, opcache) plus what the OpenReceive engine needs (gmp,
# sodium, mbstring), and Composer.
ARG PHP_VERSION=8.3
FROM php:${PHP_VERSION}-cli

RUN apt-get update && apt-get install -y --no-install-recommends \
        libgmp-dev libicu-dev libzip-dev libpng-dev libjpeg62-turbo-dev libfreetype6-dev libwebp-dev unzip git \
    && docker-php-ext-configure gd --with-freetype --with-jpeg --with-webp \
    && docker-php-ext-install -j"$(nproc)" gmp intl zip gd pdo_mysql bcmath opcache \
    && rm -rf /var/lib/apt/lists/*

COPY --from=composer:2 /usr/bin/composer /usr/bin/composer

RUN { echo 'memory_limit=2G'; echo 'date.timezone=UTC'; echo 'opcache.enable_cli=0'; } > /usr/local/etc/php/conf.d/shopware.ini

WORKDIR /work
