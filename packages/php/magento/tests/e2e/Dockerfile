# Magento Open Source from its public GitHub source (no Marketplace keys
# needed), on PHP 8.3 with Apache, for the module's end-to-end run. The
# module itself is not in the image: run.sh installs the staged build from a
# Composer path repository, the way a merchant's composer require does.
FROM php:8.3-apache

RUN apt-get update \
 && apt-get install -y --no-install-recommends git unzip libfreetype6-dev libjpeg62-turbo-dev libpng-dev \
    libicu-dev libxslt1-dev libzip-dev libgmp-dev default-mysql-client \
 && docker-php-ext-configure gd --with-freetype --with-jpeg \
 && docker-php-ext-install -j"$(nproc)" bcmath gd intl pdo_mysql soap xsl zip sockets gmp ftp opcache \
 && rm -rf /var/lib/apt/lists/* \
 && a2enmod rewrite headers \
 && sed -ri 's#/var/www/html#/var/www/magento/pub#g' /etc/apache2/sites-available/000-default.conf \
 && printf '<Directory /var/www/magento/pub>\n  AllowOverride All\n</Directory>\n' > /etc/apache2/conf-enabled/magento.conf \
 && printf 'memory_limit=4G\nmax_execution_time=1800\nrealpath_cache_size=10M\n' > /usr/local/etc/php/conf.d/magento.ini

COPY --from=composer:2 /usr/bin/composer /usr/bin/composer

ARG MAGENTO_REF=2.4.8-p3
RUN git clone --depth 1 --branch "$MAGENTO_REF" https://github.com/magento/magento2 /var/www/magento \
 && cd /var/www/magento \
 && COMPOSER_ALLOW_SUPERUSER=1 composer install --no-dev --no-interaction --no-progress --prefer-dist \
 && chown -R www-data:www-data /var/www/magento

WORKDIR /var/www/magento
