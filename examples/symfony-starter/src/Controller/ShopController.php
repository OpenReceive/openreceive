<?php

namespace App\Controller;

use App\Catalog;
use Doctrine\DBAL\Connection;
use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Cookie;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\HttpKernel\Exception\NotFoundHttpException;
use Symfony\Component\Routing\Attribute\Route;
use Symfony\Component\Uid\Uuid;

final class ShopController extends AbstractController
{
    public const VISITOR_COOKIE = 'visitor';

    public function __construct(private readonly Connection $db)
    {
    }

    #[Route('/', name: 'home', methods: ['GET'])]
    public function home(): Response
    {
        return $this->render('index.html.twig', [
            'product' => Catalog::PRODUCT_NAME,
            'price' => Catalog::PRICE,
            'currency' => Catalog::CURRENCY,
        ]);
    }

    /** Creates the order first; its id is the OpenReceive reference. */
    #[Route('/buy', name: 'buy', methods: ['POST'])]
    public function buy(Request $request): Response
    {
        $visitor = $request->cookies->get(self::VISITOR_COOKIE);
        $newVisitor = !is_string($visitor) || !preg_match('/^[0-9a-f]{32}$/', $visitor);
        if ($newVisitor) {
            $visitor = bin2hex(random_bytes(16));
        }
        $id = Uuid::v4()->toRfc4122();
        $this->db->insert('orders', [
            'id' => $id,
            'visitor' => $visitor,
            'product_name' => Catalog::PRODUCT_NAME,
            'amount' => Catalog::PRICE,
            'currency' => Catalog::CURRENCY,
            'created_at' => gmdate('c'),
        ]);
        $response = $this->redirectToRoute('order', ['id' => $id], Response::HTTP_SEE_OTHER);
        if ($newVisitor) {
            // A random id in a long-lived cookie: the payer can come back to a
            // pending payment or a swap refund weeks later.
            $response->headers->setCookie(Cookie::create(self::VISITOR_COOKIE, $visitor, new \DateTimeImmutable('+30 days'), '/', null, $request->isSecure(), true, false, Cookie::SAMESITE_LAX));
        }
        return $response;
    }

    /** The order's own URL. Only the browser that placed the order may open it. */
    #[Route('/orders/{id}', name: 'order', methods: ['GET'])]
    public function order(string $id, Request $request): Response
    {
        $order = $this->db->fetchAssociative('SELECT * FROM orders WHERE id = ?', [$id]);
        if ($order === false || $order['visitor'] !== $request->cookies->get(self::VISITOR_COOKIE)) {
            throw new NotFoundHttpException();
        }
        return $this->render('order.html.twig', ['order' => $order, 'paid' => $order['state'] === 'paid']);
    }
}
