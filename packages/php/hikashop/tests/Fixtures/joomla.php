<?php

declare(strict_types=1);

/*
 * Stand-ins for the Joomla and HikaShop classes the plugin's order pages
 * call: enough of each to run the plugin's own hooks as HikaShop would. Each
 * one does what the method of the same name does for those pages; nothing
 * else.
 */

namespace Joomla\Database {
    interface DatabaseInterface
    {
        public function getPrefix(): string;
    }
}

namespace Joomla\CMS\Session {
    final class Session
    {
        /** Joomla's form token: one per session. */
        public static function getFormToken(): string
        {
            return \JoomlaFixture::session()->get('session.token', '') ?: \JoomlaFixture::newFormToken();
        }
    }
}

namespace Joomla\CMS\Uri {
    final class Uri
    {
        public static function root(bool $pathonly = false): string
        {
            return $pathonly ? '' : 'https://shop.example/';
        }
    }
}

namespace Joomla\CMS {
    final class Factory
    {
        public static ?object $application = null;

        public static function getApplication(): object
        {
            return self::$application ??= new \JoomlaFixtureApplication();
        }

        public static function getContainer(): object
        {
            return new class () {
                public function get(string $id): object
                {
                    return new \JoomlaFixtureDatabase();
                }
            };
        }
    }
}

namespace {
    /** The site the stand-ins act on. */
    final class JoomlaFixture
    {
        /** @var array<string, string> HikaShop's configuration. */
        public static array $configuration = [];

        /** A new browser: no session yet. */
        public static function reset(): void
        {
            \Joomla\CMS\Factory::$application = null;
            self::$configuration = [];
        }

        public static function session(): JoomlaFixtureSession
        {
            return \Joomla\CMS\Factory::getApplication()->getSession();
        }

        public static function newFormToken(): string
        {
            $token = bin2hex(random_bytes(16));
            self::session()->set('session.token', $token);
            return $token;
        }
    }

    final class JoomlaFixtureSession
    {
        /** @var array<string, mixed> */
        private array $values = [];

        public function get(string $name, mixed $default = null): mixed
        {
            return $this->values[$name] ?? $default;
        }

        public function set(string $name, mixed $value): void
        {
            $this->values[$name] = $value;
        }

        public function has(string $name): bool
        {
            return isset($this->values[$name]);
        }
    }

    final class JoomlaFixtureApplication
    {
        private JoomlaFixtureSession $session;

        public function __construct()
        {
            $this->session = new JoomlaFixtureSession();
        }

        public function getSession(): JoomlaFixtureSession
        {
            return $this->session;
        }

        public function getLanguage(): object
        {
            return new class () {
                public function getTag(): string
                {
                    return 'en-GB';
                }
            };
        }
    }

    final class JoomlaFixtureDatabase implements \Joomla\Database\DatabaseInterface
    {
        public function getPrefix(): string
        {
            return 'jos_';
        }
    }

    /** As hikashop_config(): HikaShop's settings, each with its default. */
    function hikashop_config(): object
    {
        return new class () {
            public function get(string $name, mixed $default = null): mixed
            {
                return \JoomlaFixture::$configuration[$name] ?? $default;
            }
        };
    }

    /** The base of HikaShop's payment plugins: what the plugin's page hooks use of it. */
    class hikashopPaymentPlugin
    {
        public $removeCart = false;

        public function onPaymentDisplay(&$order, &$methods, &$usable_methods)
        {
            return true;
        }

        public function onAfterOrderConfirm(&$order, &$methods, $method_id)
        {
            return true;
        }

        public function onPaymentConfiguration(&$element)
        {
        }

        /** As HikaShop's: the thank-you page draws a section as a card. */
        protected function thankYouSection($title, $html)
        {
            return '<section>' . ($title !== '' ? '<h2>' . $title . '</h2>' : '') . $html . '</section>';
        }
    }
}
