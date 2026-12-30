import { isValidSwapAddressForPayInAsset } from "@openreceive/core";
import {
  classifySwapTransportFailure,
  type getSwapAssetInfo,
  isSwapPayInAsset,
  listSwapAssetInfo,
  type SwapOrder,
  type SwapPayInAsset,
  type SwapProvider,
  type SwapProviderAsset,
  swapProviderWeightBudgetDenial,
} from "../swap/index.ts";
import { createCheckout } from "./checkouts.ts";
import { ServiceError, serviceError } from "./core-utils.ts";
import { emitLog } from "./logging.ts";
import { createAmountRequest, normalizeCreateCheckoutAmount } from "./requests.ts";
import { resolveCreateAmount } from "./pricing.ts";
import type {
  CreateSwapRequest,
  GetSwapRequest,
  ListSwapOptionsRequest,
  ListSwapOptionsResult,
  ServiceContext,
  PublicSwap,
  SwapCheckout,
  SwapPaymentMethod,
  SwapQuoteRequest,
  SwapQuoteResult,
  SwapRefundRequest,
  SwapData,
} from "./types.ts";

export async function listSwapOptions(
  context: ServiceContext,
  input: ListSwapOptionsRequest,
): Promise<ListSwapOptionsResult> {
  const providers = context.swapProviders;
  if (providers.length === 0) {
    emitLog(
      context.options,
      "debug",
      "swap.options.resolved",
      "No swap providers configured; payment methods are Lightning-only.",
      { option_count: 0, available_count: 0 },
    );
    return { enabled: false, options: [] };
  }

  const amountMsats = parseAmountMsats(input.amountMsats);
  const providerCatalog = await resolveSwapProviderCatalog(context, providers);
  // Providers ARE configured (checked above), so an empty catalog means every
  // one of them failed its fetch — an outage, not a configuration gap.
  const catalogUnreachable = providerCatalog.size === 0;
  const options = listSwapAssetInfo().map((asset) =>
    swapCatalogOption({
      asset,
      amountMsats,
      catalogUnreachable,
      providerAsset: providerCatalog.get(asset.pay_in_asset),
    }),
  );
  const unavailableOptions = options.filter((option) => !option.available);
  emitLog(
    context.options,
    "debug",
    "swap.options.resolved",
    "Resolved swap pay options with availability.",
    {
      amount_msats: amountMsats,
      option_count: options.length,
      available_count: options.length - unavailableOptions.length,
      unavailable_count: unavailableOptions.length,
      pay_in_assets: options.map((option) => option.payInAsset),
      unavailable: unavailableOptions.map((option) => ({
        pay_in_asset: option.payInAsset,
        reason: option.unavailableReason,
      })),
    },
  );
  return { enabled: true, options };
}

export async function quoteSwap(
  context: ServiceContext,
  input: SwapQuoteRequest,
): Promise<SwapQuoteResult> {
  const amount = normalizeCreateCheckoutAmount(input.amount);
  const payInAsset = parsePayInAsset(input.payInAsset);
  const resolved = await resolveCreateAmount({
    body: createAmountRequest(amount),
    now: context.clock(),
    priceProviders: context.priceProviders,
    priceCurrencies: context.priceCurrencies,
  });
  const provider = await selectProvider(context, payInAsset);
  const quote = await throughProvider(context, () =>
    provider.quote({ payInAsset, invoiceAmountMsats: resolved.amountMsats }),
  );
  return {
    provider: quote.provider,
    payAsset: quote.pay_asset,
    available: quote.available,
    ...(quote.pay_amount === undefined ? {} : { payAmount: quote.pay_amount }),
    ...(quote.minimum_pay_amount === undefined
      ? {}
      : { minimumPayAmount: quote.minimum_pay_amount }),
    ...(quote.maximum_pay_amount === undefined
      ? {}
      : { maximumPayAmount: quote.maximum_pay_amount }),
    ...(quote.minimum_invoice_amount_msats === undefined
      ? {}
      : { minimumInvoiceAmountMsats: quote.minimum_invoice_amount_msats }),
    ...(quote.maximum_invoice_amount_msats === undefined
      ? {}
      : { maximumInvoiceAmountMsats: quote.maximum_invoice_amount_msats }),
    ...(quote.unavailable_reason === undefined
      ? {}
      : { unavailableReason: quote.unavailable_reason }),
    ...(quote.unavailable_message === undefined
      ? {}
      : { unavailableMessage: quote.unavailable_message }),
  };
}

/**
 * Run one outbound provider call, mapping its transport failures to the
 * 502/503 the swap routes declare. A provider outage or 429 is not an
 * OpenReceive bug, and without this it reaches errorResponse as neither a
 * ServiceError nor a wallet error and reads as a generic 500.
 */
async function throughProvider<T>(
  context: ServiceContext,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    const failure = classifySwapTransportFailure(error);
    if (failure === undefined) throw error;
    if (failure === "rate_limited") logProviderRateLimit(context, error);
    if (failure === "refused") {
      throw serviceError(502, "INTERNAL", "The swap provider refused this request.");
    }
    throw serviceError(
      503,
      "INTERNAL",
      failure === "rate_limited"
        ? "The swap provider is rate limited. Please try again shortly."
        : "The swap provider is temporarily unreachable. Please try again shortly.",
      { retryable: true },
    );
  }
}

const RATE_LIMIT_LOG_INTERVAL_SECONDS = 60;
const rateLimitLogTimes = new WeakMap<ServiceContext, Map<string, number>>();

/**
 * Say in the server log why a swap call was refused for rate, and until when.
 * The payer only sees "try again shortly"; the operator needs to know whether
 * this library's own guard stopped the call or the provider answered 429.
 */
function logProviderRateLimit(context: ServiceContext, error: unknown): void {
  const denial = swapProviderWeightBudgetDenial(error);
  // Status polls arrive every few seconds per open checkout: one line a minute
  // per cause says what is happening without burying the log.
  const cause = `${denial?.provider ?? ""}:${denial?.path ?? ""}:${denial?.reason ?? "provider"}`;
  const now = context.clock();
  let logged = rateLimitLogTimes.get(context);
  if (logged === undefined) {
    logged = new Map();
    rateLimitLogTimes.set(context, logged);
  }
  const last = logged.get(cause);
  if (last !== undefined && now - last < RATE_LIMIT_LOG_INTERVAL_SECONDS) return;
  logged.set(cause, now);
  emitLog(
    context.options,
    "warn",
    "swap.provider.rate_limited",
    denial === undefined
      ? "The swap provider answered 429 (rate limited); new calls stand off until its wait is over."
      : denial.reason === "backoff"
        ? "Swap provider call refused locally: standing off after the provider's 429."
        : "Swap provider call refused locally: this process reached the per-minute limit it keeps for FixedFloat.",
    denial === undefined
      ? {}
      : {
          provider: denial.provider,
          path: denial.path,
          reason: denial.reason,
          used: denial.used,
          gate: denial.gate,
          backoff_until: denial.backoff_until,
        },
  );
}

export async function createSwap(
  context: ServiceContext,
  input: CreateSwapRequest,
): Promise<SwapCheckout> {
  const payInAsset = parsePayInAsset(input.payInAsset);
  const provider = await selectProvider(context, payInAsset);
  // Refuse before the invoice is made when the provider guard would refuse
  // the create anyway: a refused swap then costs nothing.
  await throughProvider(context, async () => {
    await provider.assertCreateAvailable?.();
  });
  const expirySeconds = provider.invoiceExpirySeconds?.({ payInAsset });
  // Strip the swap-only field: the checkout normalizer accepts exactly the
  // declared CreateCheckoutRequest fields.
  const { payInAsset: _payInAsset, ...checkoutRequest } = input;
  const checkout = await createCheckout(context, { ...checkoutRequest, expirySeconds });
  const order = await throughProvider(context, () =>
    provider.createSwap({
      payInAsset,
      bolt11: checkout.bolt11,
      invoiceAmountMsats: checkout.amountMsats,
    }),
  );
  const swapData: SwapData = {
    version: 1,
    providerOrder: recoveryOrder(order),
  };
  return {
    checkout,
    swapData,
    ...publicSwap(order, checkout.paymentHash, checkout.reference),
  };
}

export async function getSwap(context: ServiceContext, input: GetSwapRequest): Promise<PublicSwap> {
  const recovery = parseSwapData(input.swapData);
  const paymentHash = parsePaymentHash(input.paymentHash);
  const reference = parseReference(input.reference);
  const provider = requireProvider(context, recovery.providerOrder.provider);
  const current = await throughProvider(context, () => provider.getStatus(recovery.providerOrder));
  return publicSwap(current, paymentHash, reference);
}

export async function refundSwap(
  context: ServiceContext,
  input: SwapRefundRequest,
): Promise<PublicSwap> {
  const recovery = parseSwapData(input.swapData);
  const paymentHash = parsePaymentHash(input.paymentHash);
  const reference = parseReference(input.reference);
  const refundAddress = parseRefundAddress(
    input.refundAddress,
    recovery.providerOrder.pay_in_asset,
  );
  const provider = requireProvider(context, recovery.providerOrder.provider);
  const current = await throughProvider(context, () => provider.getStatus(recovery.providerOrder));
  if (current.state !== "refund_required") {
    throw serviceError(
      409,
      "CONFLICT",
      `Swap cannot be refunded from provider state ${current.state}.`,
    );
  }
  await throughProvider(context, () => provider.requestRefund(current, refundAddress));
  const refreshed = await throughProvider(context, () => provider.getStatus(current));
  return publicSwap(refreshed, paymentHash, reference);
}

async function selectProvider(
  context: ServiceContext,
  payInAsset: SwapPayInAsset,
): Promise<SwapProvider> {
  const providers = context.swapProviders;
  if (providers.length === 0) {
    throw serviceError(503, "INTERNAL", `No configured swap provider supports ${payInAsset}.`);
  }

  const failover = (provider: SwapProvider, index: number): SwapProvider => {
    if (index > 0) {
      emitLog(
        context.options,
        "warn",
        "swap.provider.failover",
        "Primary swap provider unavailable; using backup.",
        {
          provider: provider.name,
          pay_in_asset: payInAsset,
          failed_providers: providers.slice(0, index).map((entry) => entry.name),
        },
      );
    }
    return provider;
  };

  // First the provider whose whole catalog answers now (currencies and rates):
  // the one the payment-method list shows the payer, so the quote and the
  // order come from the provider whose options they chose from. The currency
  // list alone cannot say a provider is there: it is cached for a day and
  // served for two more after a failed refresh.
  for (let index = 0; index < providers.length; index += 1) {
    const provider = providers[index];
    if (provider === undefined) continue;
    let live: ReadonlySet<SwapPayInAsset>;
    try {
      live =
        provider.payInAssetCatalog === undefined
          ? await provider.supportedPayInAssets()
          : new Set((await provider.payInAssetCatalog()).map((item) => item.pay_asset));
    } catch {
      continue;
    }
    if (live.has(payInAsset)) return failover(provider, index);
    // A provider that answers and omits the asset settles nothing here; the
    // rule below decides.
    break;
  }

  // No provider answers in full. Primary-only while healthy. Backup is consulted
  // only when primary is down (throws), never to fill gaps for assets the
  // primary simply does not list.
  for (let index = 0; index < providers.length; index += 1) {
    const provider = providers[index];
    if (provider === undefined) continue;
    try {
      const supported = await provider.supportedPayInAssets();
      if (supported.has(payInAsset)) return failover(provider, index);
      // Healthy provider that omits this asset — do not fall through to backup.
      throw serviceError(503, "INTERNAL", `No configured swap provider supports ${payInAsset}.`);
    } catch (error) {
      if (error instanceof ServiceError) throw error;
      // Provider request failed — try the next configured LSC connection.
    }
  }
  throw serviceError(503, "INTERNAL", `No configured swap provider supports ${payInAsset}.`);
}

function requireProvider(context: ServiceContext, name: string): SwapProvider {
  const provider = context.swapProviders.find((candidate) => candidate.name === name);
  if (provider === undefined) {
    throw serviceError(503, "INTERNAL", `Swap provider ${name} is not configured.`);
  }
  return provider;
}

function parseSwapData(value: SwapData): SwapData {
  const payload = value;
  if (
    payload?.version !== 1 ||
    typeof payload.providerOrder !== "object" ||
    payload.providerOrder === null ||
    typeof payload.providerOrder.provider !== "string" ||
    payload.providerOrder.provider.length === 0 ||
    typeof payload.providerOrder.provider_order_id !== "string" ||
    payload.providerOrder.provider_order_id.length === 0
  ) {
    throw serviceError(400, "INVALID_REQUEST", "swapData is invalid.");
  }
  return payload;
}

function recoveryOrder(order: SwapOrder): SwapOrder {
  const { raw: _raw, ...safe } = order;
  return structuredClone(safe);
}

function publicSwap(order: SwapOrder, paymentHash: string, reference: string): PublicSwap {
  return {
    paymentHash,
    reference,
    provider: order.provider,
    payInAsset: order.pay_in_asset,
    depositAddress: order.deposit_address,
    ...(order.deposit_memo === undefined ? {} : { depositMemo: order.deposit_memo }),
    depositAmount: order.deposit_amount,
    providerState: order.state,
    providerExpiresAt: order.expires_at,
    ...(order.deposit_tx_id === undefined ? {} : { depositTxId: order.deposit_tx_id }),
    ...(order.payout_tx_id === undefined ? {} : { payoutTxId: order.payout_tx_id }),
    ...(order.refund_tx_id === undefined ? {} : { refundTxId: order.refund_tx_id }),
    ...(order.refund_reason === undefined ? {} : { refundReason: order.refund_reason }),
    ...(order.refund_amount === undefined ? {} : { refundAmount: order.refund_amount }),
    ...(order.attention === undefined ? {} : { attention: order.attention }),
    ...(order.attention_reason === undefined ? {} : { attentionReason: order.attention_reason }),
    ...(order.deposit_received_amount === undefined
      ? {}
      : { depositReceivedAmount: order.deposit_received_amount }),
    ...(order.emergency_repeat === undefined ? {} : { emergencyRepeat: order.emergency_repeat }),
    providerOrderId: order.provider_order_id,
    ...(order.fee === undefined ? {} : { fee: order.fee }),
  };
}

function parsePaymentHash(value: string): string {
  const normalized = value.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    throw serviceError(400, "INVALID_REQUEST", "paymentHash is invalid.");
  }
  return normalized;
}

function parseReference(value: string): string {
  const normalized = value.trim();
  if (normalized.length === 0 || normalized.length > 200) {
    throw serviceError(400, "INVALID_REQUEST", "reference is invalid.");
  }
  return normalized;
}

function parsePayInAsset(value: string): SwapPayInAsset {
  if (!isSwapPayInAsset(value)) {
    throw serviceError(400, "INVALID_REQUEST", "payInAsset is not supported.");
  }
  return value;
}

/**
 * A refund is the last chance to recover a mis-sent deposit, so the address is
 * checked against the order's own pay-in network with its checksum — a false
 * accept here sends the payer's money somewhere unrecoverable.
 */
function parseRefundAddress(value: string, payInAsset: unknown): string {
  if (!isSwapPayInAsset(payInAsset)) {
    throw serviceError(503, "INTERNAL", "Swap recovery requires a supported pay-in asset/network.");
  }
  const normalized = value.trim();
  if (normalized.length === 0 || normalized.length > 300) {
    throw serviceError(400, "INVALID_REQUEST", "refundAddress is invalid.");
  }
  if (!isValidSwapAddressForPayInAsset(payInAsset, normalized)) {
    throw serviceError(
      400,
      "INVALID_REQUEST",
      `refundAddress is not a valid ${payInAsset} address.`,
    );
  }
  return normalized;
}

function parseAmountMsats(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1000) {
    throw serviceError(400, "INVALID_REQUEST", "amountMsats must be an integer >= 1000.");
  }
  // Lightning invoices are whole sats; round up so catalog limits match create.
  return Math.ceil(value / 1000) * 1000;
}

async function resolveSwapProviderCatalog(
  context: ServiceContext,
  providers: readonly SwapProvider[],
): Promise<Map<SwapPayInAsset, SwapProviderAsset & { readonly provider: string }>> {
  // Use exactly one live provider: primary when healthy, otherwise the first
  // backup that answers. Do not merge catalogs across providers.
  for (let index = 0; index < providers.length; index += 1) {
    const provider = providers[index];
    if (provider === undefined) continue;
    let catalog: readonly SwapProviderAsset[];
    try {
      catalog =
        provider.payInAssetCatalog === undefined
          ? Array.from(await provider.supportedPayInAssets(), (payInAsset) => ({
              pay_asset: payInAsset,
            }))
          : await provider.payInAssetCatalog();
    } catch {
      // Catalog/rates feed down for this provider — try the next configured entry.
      continue;
    }
    if (index > 0) {
      emitLog(
        context.options,
        "warn",
        "swap.provider.failover",
        "Primary swap provider unavailable; using backup.",
        {
          provider: provider.name,
          failed_providers: providers.slice(0, index).map((entry) => entry.name),
        },
      );
    }
    const byAsset = new Map<SwapPayInAsset, SwapProviderAsset & { readonly provider: string }>();
    for (const item of catalog) {
      byAsset.set(item.pay_asset, {
        ...item,
        provider: provider.name,
      });
    }
    return byAsset;
  }
  return new Map();
}

function swapCatalogOption(input: {
  readonly asset: ReturnType<typeof getSwapAssetInfo>;
  readonly amountMsats: number;
  readonly providerAsset?: SwapProviderAsset & { readonly provider: string };
  /**
   * True when providers ARE configured but none answered its catalog fetch —
   * a transient outage, not a configuration gap. The distinction matters: the
   * unavailable label is cached per amount for up to 60s, so telling a payer
   * "not configured" during a provider blip outlasts the blip.
   */
  readonly catalogUnreachable: boolean;
}): SwapPaymentMethod {
  const { asset, amountMsats, providerAsset } = input;
  if (providerAsset === undefined) {
    return {
      payInAsset: asset.pay_in_asset,
      label: asset.label,
      networkLabel: asset.network_label,
      provider: "",
      available: false,
      ...(input.catalogUnreachable
        ? {
            unavailableReason: "provider_unreachable" as const,
            unavailableMessage: "The swap provider is temporarily unreachable.",
          }
        : {
            unavailableReason: "provider_unconfigured" as const,
            unavailableMessage: "Automated swaps are not configured for this asset.",
          }),
    };
  }

  const limitReason =
    amountMsats > 0 &&
    providerAsset.minimum_invoice_amount_msats !== undefined &&
    amountMsats < providerAsset.minimum_invoice_amount_msats
      ? "amount_too_small"
      : amountMsats > 0 &&
          providerAsset.maximum_invoice_amount_msats !== undefined &&
          amountMsats > providerAsset.maximum_invoice_amount_msats
        ? "amount_too_large"
        : undefined;
  const unavailableReason =
    limitReason ??
    (providerAsset.available === false ? providerAsset.unavailable_reason : undefined);
  const unavailableMessage =
    limitReason === "amount_too_small"
      ? "This invoice is below the provider minimum."
      : limitReason === "amount_too_large"
        ? "This invoice is above the provider maximum."
        : providerAsset.available === false
          ? providerAsset.unavailable_message
          : undefined;

  return {
    payInAsset: asset.pay_in_asset,
    label: asset.label,
    networkLabel: asset.network_label,
    provider: providerAsset.provider,
    available: unavailableReason === undefined && providerAsset.available !== false,
    ...(unavailableReason === undefined ? {} : { unavailableReason }),
    ...(unavailableMessage === undefined ? {} : { unavailableMessage }),
    ...(providerAsset.minimum_pay_amount === undefined
      ? {}
      : { minimumPayAmount: providerAsset.minimum_pay_amount }),
    ...(providerAsset.maximum_pay_amount === undefined
      ? {}
      : { maximumPayAmount: providerAsset.maximum_pay_amount }),
    ...(providerAsset.minimum_invoice_amount_msats === undefined
      ? {}
      : { minimumInvoiceAmountMsats: providerAsset.minimum_invoice_amount_msats }),
    ...(providerAsset.maximum_invoice_amount_msats === undefined
      ? {}
      : { maximumInvoiceAmountMsats: providerAsset.maximum_invoice_amount_msats }),
  };
}
