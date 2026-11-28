FROM php:8.3-cli

# OpenReceive needs gmp (the NWC transport's curve math) and sodium; the
# official image has sodium, gmp needs its headers to build.
RUN apt-get update && apt-get install -y --no-install-recommends libgmp-dev unzip curl \
    && docker-php-ext-install gmp \
    && rm -rf /var/lib/apt/lists/*
COPY --from=composer:2 /usr/bin/composer /usr/bin/composer

WORKDIR /app
COPY composer.json ./
RUN composer install --no-dev --no-scripts --no-interaction --no-progress --prefer-dist
COPY . .
RUN composer dump-autoload --optimize --no-dev

# The standalone checkout (one ES module and its stylesheet) from the GitHub
# release that matches the installed bundle. No JavaScript build needed.
RUN version="$(composer show openreceive/symfony-bundle --format=json | php -r 'echo ltrim(json_decode(stream_get_contents(STDIN), true)["versions"][0], "v");')" \
    && mkdir -p public/openreceive-checkout \
    && curl -fsSL "https://github.com/OpenReceive/openreceive/releases/download/v${version}/standalone-checkout-${version}.tar.gz" \
       | tar -xz -C public/openreceive-checkout --strip-components=1

RUN mkdir -p var/data && chown -R www-data:www-data var
USER www-data
EXPOSE 8000
# Migrations run at start (idempotent), then PHP's own server. For production,
# put the app behind PHP-FPM or FrankenPHP as you would any Symfony app.
CMD ["sh", "-c", "bin/console doctrine:migrations:migrate --no-interaction --allow-no-migration && php -S 0.0.0.0:8000 -t public"]
