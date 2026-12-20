# thirty bees 1.7.0 has no official Docker image, so this shop builds its own:
# the PHP extensions thirty bees' installer asks for, and its release for this
# PHP version. The merchant's image has no GMP, which OpenReceive needs.
FROM php:8.3-apache
RUN apt-get update \
 && apt-get install -y --no-install-recommends unzip libpng-dev libjpeg62-turbo-dev libfreetype6-dev libzip-dev libxml2-dev libicu-dev libyaml-dev \
 && docker-php-ext-configure gd --with-freetype --with-jpeg \
 && docker-php-ext-install -j4 bcmath gd zip pdo_mysql intl soap opcache \
 && pecl install yaml && docker-php-ext-enable yaml \
 && a2enmod rewrite && rm -rf /var/lib/apt/lists/*
# Apache holds a connection until its first bytes arrive. Through a published
# Docker port, a browser's spare connection left idle for 16 seconds or more
# then loses the request sent on it, and a payer waits 15 s for the next one.
RUN echo 'AcceptFilter http none' > /etc/apache2/conf-enabled/accept-filter.conf
ARG THIRTYBEES_ZIP=https://github.com/thirtybees/thirtybees/releases/download/1.7.0/thirtybees-v1.7.0-php8.3.zip
ARG THIRTYBEES_SHA256=45b7bf83e6888db18c8ed1871e3ac6a0a4db699be1a9a54c32c73b49a8fa6b38
RUN curl -fsSL -o /tmp/thirtybees.zip "$THIRTYBEES_ZIP" \
 && echo "$THIRTYBEES_SHA256  /tmp/thirtybees.zip" | sha256sum -c - \
 && unzip -q /tmp/thirtybees.zip -d /var/www/html && rm /tmp/thirtybees.zip \
 && chown -R www-data:www-data /var/www/html
