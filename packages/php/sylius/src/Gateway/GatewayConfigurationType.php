<?php

declare(strict_types=1);

namespace OpenReceive\SyliusPlugin\Gateway;

use OpenReceive\Server\Service;
use OpenReceive\Swap\LscUri;
use Symfony\Component\Form\AbstractType;
use Symfony\Component\Form\Extension\Core\Type\CheckboxType;
use Symfony\Component\Form\Extension\Core\Type\PasswordType;
use Symfony\Component\Form\FormBuilderInterface;
use Symfony\Component\Form\FormError;
use Symfony\Component\Form\FormEvent;
use Symfony\Component\Form\FormEvents;

/**
 * The payment method's gateway configuration: the receive-only NWC code and
 * the optional swap codes. Sylius encrypts the gateway configuration in the
 * database. The codes are never shown again: a blank field keeps the saved
 * code, and a new wallet code is saved only after the wallet answered as
 * receive-only. A new swap code is saved only when it is a
 * lightning+swapconnect:// code: the engine does not start on one it cannot
 * read, and that would take the Lightning checkout down with the swaps.
 */
final class GatewayConfigurationType extends AbstractType
{
    public function __construct(private readonly WalletCheck $walletCheck)
    {
    }

    public function buildForm(FormBuilderInterface $builder, array $options): void
    {
        $code = static fn (string $label, string $help): array => [
            'label' => $label,
            'help' => $help,
            'required' => false,
            'always_empty' => true,
            'attr' => ['autocomplete' => 'off', 'spellcheck' => 'false'],
        ];
        $builder
            ->add('nwc_uri', PasswordType::class, $code(
                'Receive-only NWC code',
                'A nostr+walletconnect:// code that can make invoices and list transactions, never pay. Get one at openreceive.org/get_a_nwc_code_to_receive_payments. Leave blank to keep the saved code.',
            ))
            ->add('lsc_uri_primary', PasswordType::class, $code(
                'Swap provider code (optional)',
                'A lightning+swapconnect:// code from a swap provider, for payers who pay with USDT, USDC, SOL or ETH; the provider converts them to BTC over Lightning. Leave blank to keep the saved code.',
            ))
            ->add('lsc_uri_backup', PasswordType::class, $code(
                'Backup swap provider code (optional)',
                'A second provider, used when the first is unavailable. Leave blank to keep the saved code.',
            ))
            ->add('forget_swap_codes', CheckboxType::class, [
                'label' => 'Remove the saved swap provider codes',
                'required' => false,
            ]);

        // The form's data is still the saved configuration while SUBMIT runs.
        $builder->addEventListener(FormEvents::SUBMIT, function (FormEvent $event): void {
            $saved = (array) ($event->getForm()->getData() ?? []);
            $submitted = (array) ($event->getData() ?? []);
            $config = [];
            foreach (array_keys(GatewaySettings::CODES) as $key) {
                $value = trim((string) ($submitted[$key] ?? ''));
                $config[$key] = $value !== '' ? $value : trim((string) ($saved[$key] ?? ''));
            }
            if (($submitted['forget_swap_codes'] ?? false) === true) {
                $config['lsc_uri_primary'] = '';
                $config['lsc_uri_backup'] = '';
            }
            $event->setData($config);

            foreach (['lsc_uri_primary', 'lsc_uri_backup'] as $key) {
                if ($config[$key] === '' || $config[$key] === trim((string) ($saved[$key] ?? ''))) {
                    continue;
                }
                try {
                    LscUri::parse($config[$key]);
                } catch (\InvalidArgumentException $error) {
                    $event->getForm()->get($key)->addError(new FormError('This is not a swap provider code, so it was not saved: ' . $error->getMessage()));
                }
            }

            $nwc = $event->getForm()->get('nwc_uri');
            if ($config['nwc_uri'] === '' && trim((string) (Service::processEnvironment()['NWC_URI'] ?? '')) === '') {
                $nwc->addError(new FormError('Paste the receive-only NWC code the shop is paid into.'));
                return;
            }
            if ($config['nwc_uri'] !== '' && $config['nwc_uri'] !== trim((string) ($saved['nwc_uri'] ?? ''))) {
                $problem = $this->walletCheck->problem($config['nwc_uri']);
                if ($problem !== null) {
                    $nwc->addError(new FormError('The wallet did not pass the receive-only check, so the code was not saved: ' . $problem));
                }
            }
        });
    }

    public function getBlockPrefix(): string
    {
        return 'openreceive_sylius_gateway_configuration';
    }
}
