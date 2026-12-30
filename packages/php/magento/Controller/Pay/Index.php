<?php
/**
 * Copyright (c) 2026 OpenReceive contributors. MIT License.
 */
declare(strict_types=1);

namespace OpenReceive\Payment\Controller\Pay;

use Magento\Checkout\Model\Session as CheckoutSession;
use Magento\Customer\Model\Session as CustomerSession;
use Magento\Framework\App\Action\HttpGetActionInterface;
use Magento\Framework\App\PageCache\FormKey as CookieFormKey;
use Magento\Framework\App\RequestInterface;
use Magento\Framework\Controller\Result\ForwardFactory;
use Magento\Framework\Controller\Result\RedirectFactory;
use Magento\Framework\Controller\ResultInterface;
use Magento\Framework\Data\Form\FormKey;
use Magento\Framework\Session\Config\ConfigInterface as SessionConfig;
use Magento\Framework\Stdlib\Cookie\CookieMetadataFactory;
use Magento\Framework\View\Result\PageFactory;
use Magento\Sales\Model\Order;
use OpenReceive\Payment\Block\Pay as PayBlock;
use OpenReceive\Payment\Model\Host;
use OpenReceive\Payment\Model\Runtime;

/**
 * The order's pay page, /openreceive/pay?order=<entity id>&token=<token>.
 * The link is the customer's to keep: it opens the same checkout until the
 * order is paid, then says so. Opening it lets this browser's session pay
 * the order (see Host::authorize), or, once the order can no longer be paid,
 * ask for the refund an earlier swap of it may still owe. Without parameters,
 * right after checkout, it sends the customer on to their just-placed
 * order's link.
 */
class Index implements HttpGetActionInterface
{
    /** @var RequestInterface */
    private RequestInterface $request;

    /** @var PageFactory */
    private PageFactory $pageFactory;

    /** @var RedirectFactory */
    private RedirectFactory $redirectFactory;

    /** @var ForwardFactory */
    private ForwardFactory $forwardFactory;

    /** @var CheckoutSession */
    private CheckoutSession $checkoutSession;

    /** @var CustomerSession */
    private CustomerSession $customerSession;

    /** @var Host */
    private Host $host;

    /** @var Runtime */
    private Runtime $runtime;

    /** @var FormKey */
    private FormKey $formKey;

    /** @var CookieFormKey */
    private CookieFormKey $cookieFormKey;

    /** @var CookieMetadataFactory */
    private CookieMetadataFactory $cookieMetadataFactory;

    /** @var SessionConfig */
    private SessionConfig $sessionConfig;

    /**
     * @param RequestInterface $request
     * @param PageFactory $pageFactory
     * @param RedirectFactory $redirectFactory
     * @param ForwardFactory $forwardFactory
     * @param CheckoutSession $checkoutSession
     * @param CustomerSession $customerSession
     * @param Host $host
     * @param Runtime $runtime
     * @param FormKey $formKey
     * @param CookieFormKey $cookieFormKey
     * @param CookieMetadataFactory $cookieMetadataFactory
     * @param SessionConfig $sessionConfig
     */
    public function __construct(
        RequestInterface $request,
        PageFactory $pageFactory,
        RedirectFactory $redirectFactory,
        ForwardFactory $forwardFactory,
        CheckoutSession $checkoutSession,
        CustomerSession $customerSession,
        Host $host,
        Runtime $runtime,
        FormKey $formKey,
        CookieFormKey $cookieFormKey,
        CookieMetadataFactory $cookieMetadataFactory,
        SessionConfig $sessionConfig
    ) {
        $this->request = $request;
        $this->pageFactory = $pageFactory;
        $this->redirectFactory = $redirectFactory;
        $this->forwardFactory = $forwardFactory;
        $this->checkoutSession = $checkoutSession;
        $this->customerSession = $customerSession;
        $this->host = $host;
        $this->runtime = $runtime;
        $this->formKey = $formKey;
        $this->cookieFormKey = $cookieFormKey;
        $this->cookieMetadataFactory = $cookieMetadataFactory;
        $this->sessionConfig = $sessionConfig;
    }

    /**
     * The pay page, a redirect to it, or the store's 404.
     *
     * @return ResultInterface
     */
    public function execute(): ResultInterface
    {
        $reference = (string) $this->request->getParam('order', '');
        if ($reference === '') {
            $order = $this->host->order((string) (int) $this->checkoutSession->getLastOrderId());
            if ($order === null) {
                return $this->redirectFactory->create()->setPath('checkout/cart');
            }
            $this->host->grant($order);
            return $this->redirectFactory->create()->setUrl($this->runtime->payUrl($order));
        }

        $order = $this->host->order($reference);
        $customerId = $order === null ? 0 : (int) $order->getCustomerId();
        $allowed = $order !== null && (
            $this->runtime->payTokenMatches($order, $this->request->getParam('token'))
            || ($customerId > 0 && $this->customerSession->isLoggedIn() && (int) $this->customerSession->getCustomerId() === $customerId)
        );
        if (!$allowed) {
            return $this->forwardFactory->create()->forward('noroute');
        }
        // The checkout's routes are for an order that can still be paid, and for
        // one whose earlier swap may still owe the customer a refund. Any other
        // order's page talks to none of them, so it grants nothing.
        $pending = $order->getState() === Order::STATE_PENDING_PAYMENT;
        $attempts = $this->runtime->returnAttempts((string) $order->getEntityId(), $pending);
        if ($pending || $attempts['refunds'] !== []) {
            $this->host->grant($order);
            $this->keepFormKey();
        }

        $page = $this->pageFactory->create();
        $page->getConfig()->getTitle()->set(__('Pay for order #%1', $order->getIncrementId()));
        $page->getConfig()->setRobots('NOINDEX,NOFOLLOW');
        $block = $page->getLayout()->getBlock('openreceive.pay');
        if ($block instanceof PayBlock) {
            $block->setOrder($order)->setReturnAttempts($attempts['resume'], $attempts['refunds']);
        }
        return $page;
    }

    /**
     * The page's csrf-token is the session's form key. In a browser with no
     * form_key cookie yet (a pay link opened in a new browser), Magento's
     * form-key-provider script makes up a random key for that cookie, and from
     * the next request on the session takes its form key from the cookie: the
     * checkout's later writes then carry a stale token and get 403. Setting the
     * cookie to the session's key first, as Magento's RegisterFormKeyFromCookie
     * plugin sets it, keeps the two the same.
     *
     * @return void
     */
    private function keepFormKey(): void
    {
        if ($this->cookieFormKey->get()) {
            return;
        }
        $metadata = $this->cookieMetadataFactory->createPublicCookieMetadata();
        $metadata->setDomain($this->sessionConfig->getCookieDomain());
        $metadata->setPath($this->sessionConfig->getCookiePath());
        $metadata->setSecure($this->sessionConfig->getCookieSecure());
        $metadata->setSameSite('Lax');
        $lifetime = $this->sessionConfig->getCookieLifetime();
        if ($lifetime !== 0) {
            $metadata->setDuration($lifetime);
        }
        $this->cookieFormKey->set((string) $this->formKey->getFormKey(), $metadata);
    }
}
