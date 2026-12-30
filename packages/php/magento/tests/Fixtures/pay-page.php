<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

/*
 * Stand-ins for the Magento classes the pay page's controller, block and
 * template call, written from Magento 2.4.8's own: enough of each to run
 * Controller\Pay\Index and render pay.phtml without Magento. The sessions and
 * the order are in magento.php. tests/e2e/run.sh is the run against Magento
 * itself.
 */

namespace {
    if (!function_exists('__')) {
        /** Magento's translation function: the text with its %1, %2 filled in. */
        function __(string $text, mixed ...$arguments): string
        {
            foreach ($arguments as $index => $argument) {
                $text = str_replace('%' . ($index + 1), (string) $argument, $text);
            }
            return $text;
        }
    }
}

namespace Magento\Framework\App\Action {
    interface HttpGetActionInterface
    {
    }
}

namespace Magento\Framework\App {
    interface RequestInterface
    {
        public function getParam(string $key, mixed $default = null): mixed;
    }
}

namespace Magento\Framework\App\PageCache {
    /** The form_key cookie. */
    class FormKey
    {
        public ?string $value = null;

        public function get(): ?string
        {
            return $this->value;
        }

        public function set(string $value, object $metadata): void
        {
            $this->value = $value;
        }
    }
}

namespace Magento\Framework\Data\Form {
    /** The session's form key. */
    class FormKey
    {
        public const KEY = 'theSessionsFormKey16';

        public function getFormKey(): string
        {
            return self::KEY;
        }
    }
}

namespace Magento\Framework\Session\Config {
    interface ConfigInterface
    {
    }
}

namespace Magento\Framework\Stdlib\Cookie {
    class CookieMetadataFactory
    {
        public function createPublicCookieMetadata(): object
        {
            return new class () {
                public function __call(string $name, array $arguments): self
                {
                    return $this;
                }
            };
        }
    }
}

namespace Magento\Framework\Controller {
    interface ResultInterface
    {
    }
}

namespace Magento\Framework\Controller\Result {
    use Magento\Framework\Controller\ResultInterface;

    class Redirect implements ResultInterface
    {
        public string $to = '';

        public function setPath(string $path): self
        {
            $this->to = $path;
            return $this;
        }

        public function setUrl(string $url): self
        {
            $this->to = $url;
            return $this;
        }
    }

    class RedirectFactory
    {
        public function create(): Redirect
        {
            return new Redirect();
        }
    }

    class Forward implements ResultInterface
    {
        public string $action = '';

        public function forward(string $action): self
        {
            $this->action = $action;
            return $this;
        }
    }

    class ForwardFactory
    {
        public function create(): Forward
        {
            return new Forward();
        }
    }
}

namespace Magento\Framework\View\Result {
    use Magento\Framework\Controller\ResultInterface;

    /** A page whose layout holds the pay page's block. */
    class Page implements ResultInterface
    {
        public function __construct(public readonly object $block)
        {
        }

        public function getConfig(): object
        {
            return new class () {
                public function getTitle(): object
                {
                    return new class () {
                        public function set(string $title): void
                        {
                        }
                    };
                }

                public function setRobots(string $robots): void
                {
                }
            };
        }

        public function getLayout(): object
        {
            return new class ($this->block) {
                public function __construct(private readonly object $block)
                {
                }

                public function getBlock(string $name): object|false
                {
                    return $name === 'openreceive.pay' ? $this->block : false;
                }
            };
        }
    }

    class PageFactory
    {
        public function __construct(private readonly object $block)
        {
        }

        public function create(): Page
        {
            return new Page($this->block);
        }
    }
}

namespace Magento\Framework\View\Element\Template {
    class Context
    {
    }
}

namespace Magento\Framework\View\Element {
    class Template
    {
        /** @param array<string, mixed> $data */
        public function __construct(Template\Context $context, array $data = [])
        {
        }

        /** @param array<string, mixed> $params */
        public function getUrl(string $route = '', array $params = []): string
        {
            return 'https://shop.example/' . ($params['_direct'] ?? $route);
        }

        public function getViewFileUrl(string $fileId): string
        {
            return 'https://shop.example/static/' . str_replace('::', '/', $fileId);
        }
    }
}

namespace Magento\Framework {
    class Escaper
    {
        public function escapeHtml(string $text): string
        {
            return htmlspecialchars($text, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
        }

        public function escapeHtmlAttr(string $text): string
        {
            return htmlspecialchars($text, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
        }

        public function escapeUrl(string $text): string
        {
            return htmlspecialchars($text, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
        }
    }
}

namespace Magento\Framework\View\Helper {
    class SecureHtmlRenderer
    {
        /** @param array<string, string> $attributes */
        public function renderTag(string $tag, array $attributes, ?string $content = null, bool $textContent = true): string
        {
            $html = '<' . $tag;
            foreach ($attributes as $name => $value) {
                $html .= ' ' . $name . '="' . htmlspecialchars($value, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8') . '"';
            }
            return $html . '>' . (string) $content . '</' . $tag . '>';
        }
    }
}
