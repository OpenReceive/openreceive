# Grav 2 has no official Docker image for it, so this site builds its own: the
# PHP extensions Grav asks for, and its release with the admin plugin. The
# image has no GMP, which OpenReceive needs.
FROM php:8.3-apache
RUN apt-get update \
 && apt-get install -y --no-install-recommends unzip libpng-dev libjpeg62-turbo-dev libfreetype6-dev libzip-dev libicu-dev libyaml-dev \
 && docker-php-ext-configure gd --with-freetype --with-jpeg \
 && docker-php-ext-install -j4 gd zip intl opcache \
 && pecl install yaml apcu && docker-php-ext-enable yaml apcu \
 && a2enmod rewrite && rm -rf /var/lib/apt/lists/*
# Apache holds a connection until its first bytes arrive. Through a published
# Docker port, a browser's spare connection left idle for 16 seconds or more
# then loses the request sent on it, and a payer waits 15 s for the next one.
RUN echo 'AcceptFilter http none' > /etc/apache2/conf-enabled/accept-filter.conf
ARG GRAV_ZIP=https://github.com/getgrav/grav/releases/download/2.2.47/grav-admin-v2.2.47.zip
ARG GRAV_SHA256=1aa9d5dab88e75e4cd1f4d991ea789e835b1edbb3d95702f9a278886d811cf9a
RUN curl -fsSL -o /tmp/grav.zip "$GRAV_ZIP" \
 && echo "$GRAV_SHA256  /tmp/grav.zip" | sha256sum -c - \
 && unzip -q /tmp/grav.zip -d /tmp && cp -a /tmp/grav-admin/. /var/www/html/ && rm -rf /tmp/grav.zip /tmp/grav-admin \
 && chown -R www-data:www-data /var/www/html
