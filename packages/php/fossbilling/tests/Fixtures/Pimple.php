<?php

declare(strict_types=1);

// FOSSBilling's container, Pimple, is not installed in a source checkout. This
// stands in for it, only when the real one is not loaded.

namespace Pimple;

if (!class_exists(Container::class)) {
    class Container implements \ArrayAccess
    {
        /** @var array<string, mixed> */
        private array $values = [];

        public function offsetExists(mixed $offset): bool
        {
            return isset($this->values[$offset]);
        }

        public function offsetGet(mixed $offset): mixed
        {
            return $this->values[$offset];
        }

        public function offsetSet(mixed $offset, mixed $value): void
        {
            $this->values[$offset] = $value;
        }

        public function offsetUnset(mixed $offset): void
        {
            unset($this->values[$offset]);
        }
    }
}
