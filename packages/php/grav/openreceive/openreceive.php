<?php

declare(strict_types=1);

namespace Grav\Plugin;

use Grav\Common\Data\Data;
use Grav\Common\Plugin;
use OpenReceiveGrav\Endpoint;
use OpenReceiveGrav\Placeholders;
use OpenReceiveGrav\Runtime;
use OpenReceiveGrav\Status;
use RocketTheme\Toolbox\Event\Event;

/**
 * Pay buttons, paid downloads and paywalls, paid over Bitcoin Lightning into
 * the site owner's own wallet. The work is in src/; this file only connects it
 * to Grav's events.
 */
class OpenreceivePlugin extends Plugin
{
    public static function getSubscribedEvents(): array
    {
        return [
            'onPluginsInitialized' => ['onPluginsInitialized', 0],
            'onSchedulerInitialized' => ['onSchedulerInitialized', 0],
            'onAdminSave' => ['onAdminSave', 0],
        ];
    }

    public function autoload(): void
    {
        require_once __DIR__ . '/autoload.php';
    }

    /**
     * The tags are replaced wherever Grav renders a page, the admin and the
     * command line included: they all share one cache, and a paywall must not
     * depend on who filled it.
     */
    public function onPluginsInitialized(): void
    {
        $this->autoload();
        $this->enable([
            // Before any shortcode or Twig in the page: a paywall's text goes first.
            'onPageContentRaw' => ['onPageContentRaw', 10000],
            'onPageContent' => ['onPageContent', 0],
        ]);
        $path = (string) $this->grav['uri']->path();
        if (!$this->isAdmin() && str_starts_with($path, '/openreceive/')) {
            $this->enable(['onPagesInitialized' => ['onPagesInitialized', 10000]]);
        }
    }

    /** The plugin's routes. They need the site's pages: a price comes from the page that has it. */
    public function onPagesInitialized(): void
    {
        $this->grav->close(Endpoint::handle(
            strtoupper((string) ($_SERVER['REQUEST_METHOD'] ?? 'GET')),
            substr((string) $this->grav['uri']->path(), strlen('/openreceive')),
            function_exists('getallheaders') ? getallheaders() : [],
            $_GET,
            (string) file_get_contents('php://input'),
            $_SERVER,
        ));
    }

    public function onPageContentRaw(Event $event): void
    {
        $page = $event['page'];
        $markdown = $page->getRawContent();
        if (!is_string($markdown) || stripos($markdown, 'openreceive') === false) {
            return;
        }
        $content = Placeholders::render($markdown, $page);
        if ($content !== $markdown) {
            $page->setRawContent($content);
            $page->addContentMeta('openreceive', true);
        }
    }

    /** Runs for a cached page too, where onPageContentRaw does not. */
    public function onPageContent(Event $event): void
    {
        if ($event['page']->getContentMeta('openreceive')) {
            $this->grav['assets']->addCss('plugin://openreceive/assets/openreceive-grav.css');
            // Out of the pipeline: it loads the checkout from its own folder.
            $this->grav['assets']->addJsModule('plugin://openreceive/assets/openreceive-grav.js', ['pipeline' => false]);
        }
    }

    /** Records the payment of somebody who paid and never came back. */
    public function onSchedulerInitialized(Event $event): void
    {
        $this->autoload();
        $event['scheduler']->addFunction([Runtime::class, 'reconcile'], [], 'openreceive-reconcile')->at('*/5 * * * *')->onlyOne();
    }

    /** A new wallet code is saved only after the wallet answered as receive-only, a new swap code only when it reads as one. */
    public function onAdminSave(Event $event): void
    {
        $settings = $event['object'];
        // By the file it goes to: the admin names the form by more than one path.
        $file = $settings instanceof Data ? (string) $settings->file()?->filename() : '';
        if (!str_ends_with(str_replace('\\', '/', $file), '/plugins/openreceive.yaml')) {
            return;
        }
        $code = trim((string) $settings->get('nwc_uri'));
        $swap = trim((string) $settings->get('lsc_uri_primary'));
        $newCode = $code !== '' && $code !== trim((string) $this->config->get('plugins.openreceive.nwc_uri'));
        $newSwap = $swap !== '' && $swap !== trim((string) $this->config->get('plugins.openreceive.lsc_uri_primary'));
        if (!$newCode && !$newSwap) {
            return;
        }
        $this->autoload();
        try {
            if ($newSwap) {
                Runtime::checkSwapCode($swap);
            }
            if ($newCode) {
                Runtime::checkWalletCode($code, $swap);
            }
        } catch (\Throwable $error) {
            $message = 'Nothing was saved. ' . Runtime::errorMessage($error, $code, $swap);
            throw class_exists(Api\Exceptions\ValidationException::class) ? new Api\Exceptions\ValidationException($message) : new \RuntimeException($message);
        }
    }

    /** The settings page's overview: what is missing, and the last payments. */
    public static function status(): string
    {
        require_once __DIR__ . '/autoload.php';
        return Status::html();
    }
}
