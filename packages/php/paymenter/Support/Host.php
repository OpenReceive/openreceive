<?php

declare(strict_types=1);

namespace Paymenter\Extensions\Gateways\OpenReceive\Support;

use App\Helpers\ExtensionHelper;
use App\Models\Invoice;
use Illuminate\Support\Facades\Auth;
use OpenReceive\Host as OpenReceiveHost;
use OpenReceive\PaymentSettlement;
use OpenReceive\Server\AuthorizeContext;
use OpenReceive\Storage\PaymentsSchema;

/**
 * The bridge between the engine and Paymenter's invoices. The reference is
 * the invoice id; Paymenter owns the invoice, its owner and its amount.
 */
final class Host implements OpenReceiveHost
{
    public static function invoice(string $reference): ?Invoice
    {
        if (!preg_match('/\A[1-9][0-9]{0,17}\z/', $reference)) {
            return null;
        }
        return Invoice::find((int) $reference);
    }

    /** Only the signed-in client the invoice belongs to may pay it or follow its payment. */
    public function authorize(AuthorizeContext $context): bool
    {
        $invoice = self::invoice($context->reference());
        return $invoice !== null && self::owns($invoice);
    }

    /** Whether the signed-in client is the one the invoice belongs to. */
    public static function owns(Invoice $invoice): bool
    {
        $user = Auth::id();
        return $user !== null && (int) $invoice->user_id === (int) $user;
    }

    /** What is still due on a pending invoice, in its own currency. */
    public function amountFor(string $reference): ?array
    {
        $invoice = self::invoice($reference);
        if ($invoice === null || $invoice->status !== Invoice::STATUS_PENDING) {
            return null;
        }
        $remaining = number_format((float) $invoice->remaining, 2, '.', '');
        if ((float) $remaining <= 0) {
            return null;
        }
        return [
            'currency' => strtoupper((string) $invoice->currency_code),
            'value' => $remaining,
            'description' => 'Invoice #' . ($invoice->number ?: $invoice->id),
        ];
    }

    /**
     * Records the payment on the invoice inside the settlement transaction,
     * so the two commit together. The payment hash is the transaction id,
     * which makes a repeat a no-op in Paymenter as well.
     *
     * What is recorded is what the buyer was charged, which Paymenter takes
     * off the invoice: a total that changed since leaves the difference due.
     * Paymenter keeps no currency on a payment, so one made for the invoice
     * in another currency (staff can change an invoice's currency) is not
     * recorded at all: any number written there would be read in the
     * invoice's currency of today. The settled payment row and the log line
     * are its record, and the invoice stays as it is for the shop to settle.
     */
    public function onPaid(PaymentSettlement $settlement): void
    {
        $invoice = self::invoice($settlement->reference);
        if ($invoice === null) {
            throw new \RuntimeException("Invoice {$settlement->reference} is missing; its payment {$settlement->paymentHash} is settled in the wallet.");
        }
        $rows = $settlement->connection?->query('SELECT checkout_data FROM ' . PaymentsSchema::DEFAULT_TABLE . ' WHERE payment_hash = ?', [$settlement->paymentHash]) ?? [];
        $charged = self::charged($rows[0]['checkout_data'] ?? null);
        $currency = strtoupper((string) $invoice->currency_code);
        if ($charged === null || $charged['currency'] !== $currency) {
            (new LaravelLogger())->error(
                "Invoice {$invoice->id}: a payment of " . ($charged === null ? 'an unknown amount' : "{$charged['value']} {$charged['currency']}")
                . " arrived (payment hash {$settlement->paymentHash}), but the invoice is in {$currency} now. Nothing was recorded on the invoice."
                . ' The money is in your wallet: record the payment on the invoice by hand, or refund it.'
            );
            return;
        }
        ExtensionHelper::addPayment($invoice->id, Runtime::EXTENSION, $charged['value'], transactionId: $settlement->paymentHash);
    }

    /**
     * What the buyer was charged, from an attempt's committed checkout data:
     * the invoice's amount and currency when the Lightning invoice was made.
     * Null when the data does not say.
     *
     * @return array{value: string, currency: string}|null
     */
    public static function charged(mixed $checkoutData): ?array
    {
        $checkout = is_string($checkoutData) ? json_decode($checkoutData, true) : $checkoutData;
        $fiat = is_array($checkout) ? ($checkout['fiat_quote']['fiat'] ?? null) : null;
        if (!is_array($fiat) || !is_string($fiat['value'] ?? null) || !is_string($fiat['currency'] ?? null)
            || preg_match('/\A[0-9]+(?:\.[0-9]+)?\z/', $fiat['value']) !== 1 || preg_match('/\A[A-Za-z]{3}\z/', $fiat['currency']) !== 1) {
            return null;
        }
        return ['value' => $fiat['value'], 'currency' => strtoupper($fiat['currency'])];
    }
}
