// Kernel vocabularies shared by every engine (spec/data/kernel-tables.json).
export {
  OPENRECEIVE_ATTEMPT_EXPIRY_GRACE_SECONDS,
  OPENRECEIVE_NWC_NOTIFICATION_TYPES,
  OPENRECEIVE_NWC_REQUIRED_RECEIVE_METHODS,
  OPENRECEIVE_NWC_SPEND_METHODS,
  OPENRECEIVE_TRANSACTION_PAGE_LIMIT,
} from "./generated/contracts.ts";
// Errors
export type { ErrorBody, ErrorCode } from "./errors/index.ts";
export {
  isErrorCode,
  isRetryableErrorCode,
  OpenReceiveError,
} from "./errors/index.ts";
export type {
  BitcoinAmount,
  BtcFiatRateMap,
  Decimal,
  MoneyAmount,
} from "./money/decimal.ts";
// Exact integer/decimal money math (bigint — never binary floats). The one
// decimal engine: rate quoting and the Node swap providers parse through it.
export {
  ceilDiv,
  convertAmountViaBtcRates,
  decimalScaleFactor,
  formatDecimal,
  isBitcoinAmountCurrency,
  multiplyAmount,
  OPENRECEIVE_SATS_PER_BTC,
  DecimalError,
  PriceFeedError,
  parseDecimal,
  sumAmounts,
} from "./money/decimal.ts";
// NWC client
export type {
  ListTransactionsRequest,
  ListTransactionsResult,
  MakeInvoiceRequest,
  MakeInvoiceResult,
  NwcEncryptionMode,
  NwcTransaction,
  NwcUriParseErrorCode,
  ReceiveNwcClient,
  TransactionState,
  ParsedNwcConnection,
  RedactedNwcConnection,
  WalletCapabilitySummary,
} from "./nwc/client.ts";
export {
  formatInvalidNwcMessage,
  formatMissingNwcMessage,
  formatSpendCapabilityRefusedMessage,
  formatSpendCapabilityWarningMessage,
  isTransactionSettled,
  NwcUriParseError,
  OPENRECEIVE_NWC_CODE_HELP_URL,
  OPENRECEIVE_NWC_METADATA_MAX_BYTES,
  parseNwcUri,
  redactNwcUri,
} from "./nwc/client.ts";
export type {
  PaidPayment,
  PaymentCheck,
  PaymentDetails,
  PaymentStatus,
  ReconcilePaymentAttempt,
  ReconcilePaymentsOptions,
} from "./payments.ts";
// Storage-free payment verification and reconciliation.
export { reconcilePaymentAttempts } from "./payments.ts";
export { createPaymentScanWindow, scanPaymentSlice } from "./payment-scan.ts";
export type { ScanAttempt, PaymentScanWindow, PaymentScanSlice } from "./payment-scan.ts";
// The one canonical statement of the host's exactly-once fulfillment duty,
// rendered into every generated file, migration template, and wiring guide so
// the guidance can never drift.
export {
  fulfillmentNote,
  fulfillmentNoteMarkdown,
} from "./fulfillment-note.ts";
export type {
  PaymentsDdlOptions,
  PaymentsDialect,
} from "./payments-ddl.ts";
// Canonical openreceive_payments / openreceive_meta DDL — the ONE rendering
// both @openreceive/http and the scaffold CLI build their migrations from.
export {
  OPENRECEIVE_PAYMENTS_SCHEMA_VERSION,
  paymentsColumnNames,
  paymentsDdlStatements,
  paymentsHashCheckSql,
  paymentsIndexName,
  paymentsMetaKeyColumn,
  paymentsSeedSql,
  paymentsStatusCheckSql,
} from "./payments-ddl.ts";
// The Supabase migration (tables plus the locked write functions) that
// `@openreceive/http`'s HTTPS repository calls and the scaffold CLI emits.
export {
  OPENRECEIVE_ON_PAID_STUB_MARKER,
  OPENRECEIVE_SUPABASE_FUNCTIONS_VERSION,
  OPENRECEIVE_SUPABASE_STALE_SQLSTATE,
  supabasePaymentsMigrationSql,
} from "./payments-supabase.ts";
export type {
  CachedPriceFeedOptions,
  BtcFiatRateMapWithSource,
  DirectAmountQuote,
  LivePriceSourceId,
  PriceFeedHealthCheck,
  PriceSourceId,
  RateQuote,
  ResolvedPriceProvider,
  SourcedPriceProvider,
  QuoteFiatToMsatsRequest,
  QuoteFiatToMsatsWithPriceRequest,
  SimplePriceFetch,
} from "./rates/index.ts";
// Rates — public quoting / provider surface (HTTP Simple Price helpers stay module-local)
export {
  CachedPriceFeed,
  createCachedLivePriceFeed,
  getBtcFiatRatesWithFallback,
  isQuotedFiatCurrency,
  isResolvedPriceProvider,
  OPENRECEIVE_MAX_AMOUNT_MSATS,
  OPENRECEIVE_MIN_AMOUNT_MSATS,
  OPENRECEIVE_PRICE_FEED_FALLBACK_URL_ENV,
  OPENRECEIVE_PRICE_FEED_PRIMARY_URL_ENV,
  quoteBitcoinAmountToMsats,
  quoteFiatToMsatsWithPrice,
  quotedFiatCurrencies,
  StaticPriceProvider,
  unquotedFiatCurrencyMessage,
} from "./rates/index.ts";
export type {
  SettlementFinalitySignal,
  TransactionSettlementDetection,
  TransactionSettlementStatus,
} from "./settlement/index.ts";
// Settlement classification
export { classifyTransactionSettlement } from "./settlement/index.ts";
export type { SwapAddressNetwork } from "./swap/address.ts";
// Swap address validation (deposit + refund), checksum-aware per network
export {
  getSwapRefundAddressError,
  isValidAddressForSwapNetwork,
  isValidSwapAddressForPayInAsset,
  payInAssetNetwork,
  swapAddressNetworkForPayInAsset,
} from "./swap/address.ts";
// The shared pay-in asset table, read by the browser's fee breakdown: a USD
// stablecoin's fee is shown in the token, never as a fiat valuation.
export { swapPayInAssetPeggedTo } from "./swap/assets.ts";
// Shared value primitives — the one clock, the two record readers, the
// non-empty-string reader, and the undefined-field compactor. Public because
// every package needs them and a published-internal subpath would cost more
// than these five names do.
// The bounded read of another party's HTTP answer (a swap provider, a price
// feed), shared with the Node engine.
export { AnswerTooLongError, type BoundedTextSource, readTextUpTo } from "./bounded-text.ts";
export {
  compact,
  isRecord,
  nonEmptyString,
  recordOrEmpty,
  unixSeconds,
} from "./values.ts";

export {
  sanitizeLogValue,
  isSensitiveLogKey,
  redactSecrets,
  publicErrorBody,
} from "./diagnostics.ts";
