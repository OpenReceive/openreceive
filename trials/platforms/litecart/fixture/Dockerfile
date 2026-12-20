# LiteCart as a merchant runs it in Docker: the PHP extensions LiteCart's own
# Dockerfile installs, and its 2.7.3 release. Like LiteCart's, this image has
# no GMP, which OpenReceive needs.
FROM php:8.3-apache
RUN apt-get update \
 && apt-get install -y --no-install-recommends unzip libfreetype6-dev libjpeg62-turbo-dev libpng-dev libzip-dev libicu-dev libcurl4-openssl-dev \
 && docker-php-ext-configure gd --with-freetype --with-jpeg \
 && docker-php-ext-install -j4 gd mysqli zip intl curl opcache \
 && a2enmod rewrite headers expires && rm -rf /var/lib/apt/lists/*
RUN sed -ri 's/AllowOverride None/AllowOverride All/g' /etc/apache2/apache2.conf
# Apache holds a connection until its first bytes arrive. Through a published
# Docker port, a browser's spare connection left idle for 16 seconds or more
# then loses the request sent on it, and a payer waits 15 s for the next one.
RUN echo 'AcceptFilter http none' > /etc/apache2/conf-enabled/accept-filter.conf
ARG LITECART_COMMIT=415616a8790f307b8f9126e65a7a582bb21ab50b
RUN curl -fsSL "https://github.com/litecart/litecart/archive/$LITECART_COMMIT.tar.gz" | tar -xz -C /tmp \
 && cp -a "/tmp/litecart-$LITECART_COMMIT/public_html/." /var/www/html/ && rm -rf /tmp/litecart-* \
 && chown -R www-data:www-data /var/www/html
