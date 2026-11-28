# The PHP the plugin's suite and the end-to-end shop run on: what Sylius 2
# needs (gd, intl, exif, zip, pdo_mysql) plus what the OpenReceive engine
# needs (gmp, sodium, mbstring), and Composer.
ARG PHP_VERSION=8.3
FROM php:${PHP_VERSION}-cli

RUN apt-get update && apt-get install -y --no-install-recommends \
        libgmp-dev libicu-dev libzip-dev libpng-dev libjpeg62-turbo-dev libfreetype6-dev libwebp-dev unzip git \
    && docker-php-ext-configure gd --with-freetype --with-jpeg --with-webp \
    && docker-php-ext-install -j"$(nproc)" gmp intl zip gd exif pdo_mysql bcmath opcache \
    && rm -rf /var/lib/apt/lists/*

COPY --from=composer:2 /usr/bin/composer /usr/bin/composer

RUN { echo 'memory_limit=1G'; echo 'date.timezone=UTC'; } > /usr/local/etc/php/conf.d/sylius.ini

WORKDIR /plugin
