{* The markup thirty bees' own payment modules use, so every theme styles it. The click posts the form; the link itself only leads back to the payment step. *}
<form action="{$openreceive_action|escape:'html':'UTF-8'}" method="post">
  <p class="payment_module">
    <a class="openreceive" href="{$openreceive_action|escape:'html':'UTF-8'}" style="background-image: url('{$openreceive_logo|escape:'html':'UTF-8'}'); background-position: 17px center; background-repeat: no-repeat;" onclick="this.closest('form').submit(); return false;">
      {l s='Pay with %s' sprintf=[$openreceive_name] mod='openreceive'}&nbsp;<span>{l s='(this places your order; you pay on the next page)' mod='openreceive'}</span>
    </a>
  </p>
</form>
