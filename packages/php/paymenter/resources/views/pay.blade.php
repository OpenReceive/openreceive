{{-- Livewire loads these once per page, in the order written. The scripts
     come first: Livewire walks these tags while it moves each stylesheet into
     the page, which skips the tag right after a stylesheet. A script is
     copied, not moved, so the stylesheet after the scripts still loads. --}}
@assets
<script type="module" src="{{ $script }}"></script>
<script>
    // The payment is already recorded on the invoice when the checkout reports
    // it settled. "Payment received" stays for two seconds before the invoice's
    // page takes over. The event does not bubble; a capturing listener still sees it.
    // A refund screen of an earlier swap is not the invoice's payment.
    document.addEventListener('openreceive-settled', (event) => {
        if (event.target?.hasAttribute?.('refund-only')) return;
        const url = event.target?.dataset?.returnUrl;
        if (url) window.setTimeout(() => window.location.assign(url), 2000);
    }, true);
</script>
<link rel="stylesheet" href="{{ $style }}">
@endassets

{{-- wire:ignore: the invoice page re-renders while it waits, and must leave the live checkout alone.
     The elements are made, with every value escaped, by Runtime::checkoutElements. --}}
<div wire:ignore class="mt-2">
    {!! $elements !!}
</div>
