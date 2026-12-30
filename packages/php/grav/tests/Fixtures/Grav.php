<?php

declare(strict_types=1);

// Stand-ins for the few Grav classes the plugin's page lookup asks, with
// Grav's own names and shapes (Grav 1.7 and 2, Login 3): the container, a
// page, a settings object and a signed-in or anonymous user. Only what the
// lookup uses is here.

namespace Grav\Common {
    if (!class_exists(Grav::class, false)) {
        /** @implements \ArrayAccess<string, mixed> */
        final class Grav implements \ArrayAccess
        {
            /** @var array<string, mixed> the services a test put in */
            public static array $services = [];

            public static function instance(): self
            {
                return new self();
            }

            public function offsetExists(mixed $offset): bool
            {
                return isset(self::$services[$offset]);
            }

            public function offsetGet(mixed $offset): mixed
            {
                return self::$services[$offset];
            }

            public function offsetSet(mixed $offset, mixed $value): void
            {
                self::$services[(string) $offset] = $value;
            }

            public function offsetUnset(mixed $offset): void
            {
                unset(self::$services[$offset]);
            }
        }
    }
}

namespace Grav\Common\Data {
    if (!class_exists(Data::class, false)) {
        final class Data
        {
            /** @param array<string, mixed> $items */
            public function __construct(private readonly array $items = [])
            {
            }

            public function get(string $name, mixed $default = null): mixed
            {
                return $this->items[$name] ?? $default;
            }
        }
    }
}

namespace Grav\Common\User\Interfaces {
    if (!interface_exists(UserInterface::class, false)) {
        interface UserInterface
        {
        }
    }
}

namespace Grav\Common\Page\Interfaces {
    if (!interface_exists(PageInterface::class, false)) {
        interface PageInterface
        {
            public function published(): bool;

            public function rawRoute(): string;

            public function header(): object;
        }
    }
}
