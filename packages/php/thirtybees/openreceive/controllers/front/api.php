<?php

declare(strict_types=1);

use OpenReceiveThirtyBees\Endpoint;

if (!defined('_PS_VERSION_')) {
    exit;
}

/**
 * The checkout's routes: /module/openreceive/api?path=/checkouts and the
 * rest, or index.php?fc=module&module=openreceive&controller=api&path=… with
 * friendly URLs off. Every answer is the engine's JSON.
 */
class OpenReceiveApiModuleFrontController extends ModuleFrontController
{
    /** Follows the shop's own SSL setting; without this a page over HTTPS would be sent to HTTP. */
    public $ssl = true;

    public $content_only = true;

    public function __construct()
    {
        parent::__construct();
        $this->ajax = true;
    }

    /** No page around the answer, so none of the theme's hooks run. */
    public function initContent()
    {
    }

    public function displayAjax()
    {
        $answer = Endpoint::handle(
            strtoupper((string) ($_SERVER['REQUEST_METHOD'] ?? 'GET')),
            (string) Tools::getValue('path'),
            function_exists('getallheaders') ? (getallheaders() ?: []) : [],
            (string) file_get_contents('php://input'),
            $_SERVER,
        );
        // Anything thirty bees changed in its cookie goes out before the body.
        $this->context->cookie->write();
        http_response_code($answer['status']);
        foreach ($answer['headers'] as $name => $values) {
            header($name . ': ' . implode(', ', $values));
        }
        echo $answer['body'];
    }
}
