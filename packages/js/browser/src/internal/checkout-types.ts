// The browser's shared type vocabulary: checkout snapshots and their derived
// display/state shapes, element attribute and listener options, theme models,
// payment-wizard models, and transaction-detail rows. Types only — the values
// they are derived from live in ./dom-contract.ts.

import type { AssetIndexEntry, PaymentWizardRoute } from "@openreceive/provider-data";
import type { PaymentIconId } from "../generated/payment-icon-svgs.ts";
import type { CheckoutStateLabels } from "./checkout-format.ts";
import type {
  CheckoutElementEventName,
  OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES,
  OPENRECEIVE_CHECKOUT_ELEMENT_TAG_NAME,
  OPENRECEIVE_THEME_TOGGLE_ELEMENT_ATTRIBUTES,
  OPENRECEIVE_THEME_TOGGLE_ELEMENT_TAG_NAME,
} from "./dom-contract.ts";
import type { UnixSeconds } from "./unix-seconds.ts";

export interface TransientFeedbackOptions<T> {
  readonly resetValue: T;
  readonly delayMs?: number;
  readonly setTimeout?: typeof globalThis.setTimeout;
  readonly clearTimeout?: typeof globalThis.clearTimeout;
  readonly onValue: (value: T) => void;
}

export interface TransientFeedbackController<T> {
  show(value: T): void;
  clear(): void;
}

export interface TickingValueOptions {
  readonly active?: boolean;
  readonly intervalMs?: number;
  /** Clock returning unix **seconds** ({@link UnixSeconds}), not milliseconds. */
  readonly now?: () => UnixSeconds;
  readonly setInterval?: typeof globalThis.setInterval;
  readonly clearInterval?: typeof globalThis.clearInterval;
  readonly onValue: (value: number) => void;
}

export interface TickingValueController {
  start(): void;
  stop(): void;
  refresh(): void;
}

export interface QrEncoder {
  toString(payload: string, options: Record<string, unknown>): Promise<string> | string;
  toDataURL?(payload: string, options: Record<string, unknown>): Promise<string> | string;
}

export interface QrOptions {
  encoder?: QrEncoder;
  width?: number;
}

export interface CopyInvoiceOptions {
  invoice: string;
  clipboard?: Pick<Clipboard, "writeText">;
  logger?: BrowserLoggerOption;
  logContext?: BrowserLogContext;
}

export type BrowserLogLevel = "debug" | "info" | "warn" | "error";

export interface BrowserLogEntry {
  readonly level: BrowserLogLevel;
  readonly event: string;
  readonly message: string;
  readonly [key: string]: unknown;
}

export type BrowserLogger = (entry: BrowserLogEntry) => void;

/**
 * Browser logger option. Omit/`undefined` attaches the built-in console logger
 * (honoring `LOG_LEVEL`). Pass `false` to disable OpenReceive browser logs.
 */
export type BrowserLoggerOption = BrowserLogger | false;

export interface BrowserLogContext {
  readonly reference?: string;
  readonly invoice_id?: string;
  readonly payment_hash?: string;
  readonly amount_msats?: number;
  readonly transaction_state?: string;
  readonly workflow_state?: string;
  readonly [key: string]: unknown;
}

export type CheckoutPhase =
  | "invoice_created"
  | "verifying"
  | "settled"
  | "expired"
  | "failed"
  | "cancelled";

export type SwapProviderState =
  | "creating_provider_order"
  | "awaiting_deposit"
  | "confirming"
  | "exchanging"
  | "paying_invoice"
  | "completed"
  | "expired"
  | "refund_required"
  | "refund_pending"
  | "refunded"
  | "attention"
  | "failed";

/**
 * Provider-reported fiat equivalents of both sides of a swap. `pay_in_fiat` is the
 * value of the crypto the payer must send; `payout_fiat` is the cart total delivered
 * to the merchant. Their gap is the swap fee the payer absorbs.
 */
export interface CheckoutInvoiceSwapFee {
  readonly currency: string;
  readonly pay_in_fiat: string;
  readonly payout_fiat: string;
}

export interface CheckoutInvoiceSwapSnapshot {
  readonly attempt_id?: string;
  readonly provider: string;
  readonly provider_order_id?: string;
  readonly pay_in_asset: string;
  readonly deposit_address: string;
  readonly deposit_memo?: string;
  readonly deposit_amount: string;
  readonly provider_state: SwapProviderState;
  readonly provider_expires_at: number;
  readonly deposit_tx_id?: string;
  readonly payout_tx_id?: string;
  readonly refund_address?: string;
  readonly refund_tx_id?: string;
  readonly attention?: boolean;
  readonly attention_reason?: string;
  readonly refund_reason?: string;
  readonly deposit_received_amount?: string;
  readonly refund_amount?: string;
  readonly fee?: CheckoutInvoiceSwapFee;
}

/**
 * Formatted fee breakout for the deposit panel: what the payer sends and how
 * much of it is the swap fee. All figures are display-ready strings. `youSend`
 * and `fee` are fiat for a floating asset and token amounts ("50.05 USDC") for
 * a stablecoin pegged to the fee currency, where a fiat valuation would read as
 * the deposit amount with a typo.
 *
 * THE ORDER'S OWN TOTAL IS NOT HERE, ON PURPOSE. A swap screen shows one
 * amount, the one to send. "$36.00" beside "37.04 USDC" is a second figure a
 * payer can type into their wallet, and a deposit of 36 does not complete the
 * order. A model that does not carry the total cannot put it on the screen.
 */
export interface SwapFeeBreakdown {
  /** What the payer sends: its fiat value ("$10.59") or, for a pegged stablecoin, the deposit amount itself ("10.59 USDC"). */
  readonly youSend: string;
  /** The swap fee absorbed by the payer (exchange spread + network fees), e.g. "$0.59" or "0.59 USDC". */
  readonly fee: string;
  /** The fee as a percentage of the amount the host asked for, e.g. "5.9%", when computable. */
  readonly feePercent?: string;
}

/** One value the payer has to reproduce, with the affordance that lets them. */
export interface SwapCopyRow {
  readonly label: string;
  readonly value: string;
  /** The untruncated string a copy button writes, when it differs from `value`. */
  readonly copyValue?: string;
  /** Render the value in a selectable field rather than a code block. */
  readonly selectable: boolean;
}

/**
 * How a deposit on this rail can actually go missing, which is what decides how
 * loud the deposit panel should be.
 *
 * The exposure comes from the deposit ADDRESS failing to pin the chain or the
 * asset, never from whether the coin is native:
 *
 * - `chain_ambiguous` — the address is byte-identical on other chains, so a
 *   withdrawal can land somewhere unreachable. Every EVM rail (`ETH_ETH`,
 *   `USDT_ETH`, `USDC_ETH`): a `0x…` address is the same string on Ethereum,
 *   Arbitrum, Optimism, Base, BSC and Polygon and carries nothing that says
 *   which. A rail whose network OpenReceive cannot classify is reported here
 *   too — an unrecognized format has no rule proving it is safe.
 * - `asset_only` — the address format pins the chain, but the asset is a token
 *   on it, and every exchange's withdrawal dropdown offers that ticker on a
 *   dozen networks (`USDT_TRON`).
 * - `pinned` — the address format pins the chain AND the asset is that chain's
 *   native coin, so neither mistake is reachable (`SOL_SOL`). Sending an SPL
 *   token to a Solana address still will not credit the order, so the panel
 *   still states the exact amount — it just does not shout about lost funds.
 *
 * `chain_ambiguous` and `asset_only` both warrant the full alarm; they are kept
 * apart because they are different mistakes and a custom UI may want to say so.
 * Note the counter-intuitive half: `ETH_ETH` is a NATIVE coin and needs the
 * alarm most of anything on the list.
 */
export type SwapDepositRisk = "chain_ambiguous" | "asset_only" | "pinned";

export interface SwapDisplayModel {
  readonly provider: string;
  readonly attemptId: string;
  readonly payInAsset: string;
  readonly assetLabel: string;
  readonly networkLabel: string;
  /**
   * Which of the two ways a deposit is lost is reachable on this rail. Drives
   * `networkWarningTitle`/`networkWarning` below, and is exposed so a custom UI
   * can pick its own chrome without re-deriving the asset table. See
   * {@link SwapDepositRisk}.
   */
  readonly depositRisk: SwapDepositRisk;
  /**
   * Deposit-panel heading. A strong alert ("Wrong currency or network = lost
   * funds") when `depositRisk` is anything but `pinned`, and a quiet
   * "Send the exact amount" when it is. A banner shown on every rail is read on
   * none, and the rails where it is load-bearing are the ones that pay for it.
   */
  readonly networkWarningTitle: string;
  /** Exact amount + asset + network to emphasize, e.g. "15.01 USDT on the Solana network". */
  readonly networkWarningEmphasis: string;
  /**
   * Full plain-text network warning (accessible / non-HTML consumers). The
   * lost-funds sentence is present only when `depositRisk` is not `pinned`.
   */
  readonly networkWarning: string;
  readonly depositAddress: string;
  readonly depositMemo?: string;
  /**
   * BARE, with no asset symbol appended: it pastes into a wallet's amount field,
   * where "0.032664 SOL" is not a number. Join the symbol at the point of
   * display if a sentence needs it.
   */
  readonly depositAmount: string;
  /**
   * Every value the payer must reproduce, as labelled rows: the deposit address,
   * the memo where the rail has one, and the amount. The amount is the one that
   * gets left out and the one that costs money — on token rails (USDT_TRON,
   * USDT_ETH, USDC_ETH) the QR encodes the bare address and carries NO amount,
   * so the payer types it off the screen, and a short send against a fixed-rate
   * swap order is an underpayment: `refund_required`, a refund form, and a payer
   * who has to come back.
   */
  readonly copyRows: readonly SwapCopyRow[];
  readonly providerStateLabel: string;
  readonly providerStateDetail: string;
  readonly state:
    | "creating"
    | "deposit"
    | "progress"
    | "settled"
    | "expired"
    | "refund_required"
    | "refund_pending"
    | "refunded"
    | "attention"
    | "failed";
  /**
   * The checkout could not read this swap's status for several polls running
   * and is still trying. `providerStateLabel`/`providerStateDetail` already say
   * so; this is the flag for a custom UI that draws its own.
   */
  readonly statusUnavailable: boolean;
  readonly expiresInSeconds: number;
  readonly countdownLabel: string;
  readonly qrPayload: string;
  /** Ready-to-render fee breakout, present when the provider reported fiat equivalents. */
  readonly feeBreakdown?: SwapFeeBreakdown;
  readonly depositTxId?: string;
  readonly payoutTxId?: string;
  readonly refundAddress?: string;
  /**
   * Whether the refund form may be submitted. The review-then-confirm gate is
   * entirely client-side: OpenReceive mints no refund tokens, the server sends
   * none, and the confirmed request carries only reference, payment_hash, and
   * refund_address.
   */
  readonly refundAllowed: boolean;
  /**
   * What to tell the payer about getting BACK to this refund screen, already
   * decided from whether the host said the checkout is resumable.
   *
   * `checkoutLabels.refundReturnWarning` — "Bookmark this page…" — is only true
   * if the checkout HAS a URL. A swap checkout that lives at one route with no
   * per-order path (a single-page shop, a modal) sends that payer back to an
   * empty checkout and their deposit is unreachable through the UI. So the
   * choice is made here, from one declared fact, rather than left to every host
   * to notice: render this string, never either label directly.
   */
  readonly refundReturnLabel: string;
  /**
   * Whether the host declared this checkout resumable — the fact
   * {@link SwapDisplayModel.refundReturnLabel} was chosen from. Exposed so a UI
   * can render the affordance the sentence names (a copy button for the URL)
   * without re-deriving the decision or string-matching the label.
   */
  readonly resumable: boolean;
  readonly refundTxId?: string;
  readonly refundReason?: string;
  readonly depositReceivedAmount?: string;
  readonly refundAmount?: string;
  readonly providerOrderId?: string;
}

export interface CheckoutInvoiceSnapshot {
  readonly invoice_id: string;
  readonly invoice?: string | null;
  readonly rail: "lightning" | "swap" | "checkout_lock";
  readonly payment_hash?: string;
  readonly amount_msats?: number;
  readonly fiat_quote?: {
    readonly fiat?: {
      readonly currency?: string;
      readonly value?: string;
    };
  } | null;
  readonly transaction_state?: string;
  readonly workflow_state?: string;
  readonly expires_at?: number;
  readonly settled_at?: number;
  readonly swap?: CheckoutInvoiceSwapSnapshot;
  /**
   * What the payer is buying, carried through from the snapshot. Data, not a
   * derived label, so it survives `normalizeCheckoutState`.
   */
  readonly description?: string;
}

export interface CheckoutPaymentMethod {
  readonly pay_in_asset: string;
  readonly label: string;
  readonly network_label: string;
  readonly provider: string;
  readonly available: boolean;
  readonly unavailable_reason?: string;
  readonly unavailable_message?: string;
  readonly pay_amount?: string;
  readonly minimum_pay_amount?: string;
  readonly maximum_pay_amount?: string;
  readonly minimum_invoice_amount_msats?: number;
  readonly maximum_invoice_amount_msats?: number;
}

/**
 * Client-side snapshot of one Checkout (the server's `Checkout` /
 * the wire's `WireCheckout`), aggregated across its payment
 * attempts as the browser polls. Snake_case because it holds wire data
 * verbatim.
 */
export interface CheckoutSnapshot {
  readonly checkout_id: string;
  readonly reference: string;
  readonly status: "open" | "paid" | "expired";
  readonly paid_at?: number;
  readonly amount_msats: number;
  readonly fiat?: {
    readonly currency: string;
    readonly value: string;
  };
  readonly active?: CheckoutInvoiceSnapshot;
  readonly invoices: readonly CheckoutInvoiceSnapshot[];
  readonly payment_methods?: readonly CheckoutPaymentMethod[];
  /**
   * What the payer is buying, in the host's own words — one display string the
   * host returned from `amountFor` / `amount_for`. OpenReceive owns no line
   * items, so this is the whole of what it carries; a richer summary is the
   * host's own markup (React `children`, the element's `order` slot).
   */
  readonly description?: string;
  /**
   * On the method picker only: the newest unpaid attempt the order already
   * has, as prepare named it. The picker polls its status so that a payer who
   * paid just before a reload sees the receipt without picking again.
   */
  readonly pending_payment_hash?: string;
}

export interface CheckoutElementAttributeOptions {
  /**
   * Order id for create mode. When no checkout snapshot is supplied, the element is rendered
   * with this as its `reference` attribute (paired with `prefix`) and owns the whole
   * create/poll lifecycle itself. Ignored when a snapshot is supplied — the snapshot's
   * `reference` wins.
   */
  readonly reference?: string;
  /**
   * Base path the shipped router is mounted at. Emitted as the element's `prefix` attribute
   * so a create-mode element (`reference` with no `invoice`) can derive its create/order
   * routes without spelling them out.
   */
  readonly prefix?: string;
  /**
   * Header name the page's `<meta name="csrf-token">` value is sent under on
   * every request the element makes. Emitted as the element's `csrf-header`
   * attribute. Default `X-CSRF-Token` (Rails, Laravel); Django reads
   * `X-CSRFToken`, WordPress REST reads `X-WP-Nonce`.
   */
  readonly csrfHeader?: string;
  /**
   * Optional create-time metadata (parity with the React `<Checkout metadata>`
   * prop): JSON-encoded onto the element's `metadata` attribute and sent with
   * the Lightning mint request.
   */
  readonly metadata?: Record<string, unknown>;
  readonly theme?: ResolvedTheme;
  readonly paymentWizard?: boolean;
  /**
   * Opt into History API URL sync to `{resumePathPrefix}/{reference}` (default `/checkout/:id`).
   * This controls URL mutation only; order-resume data remains a host concern.
   */
  readonly syncUrl?: boolean;
  /** History API path prefix when `syncUrl` is set. Default `/checkout`. */
  readonly resumePathPrefix?: string;
  /**
   * Order id from the app router (e.g. Next.js). When set, skip History API URL sync.
   */
  readonly routeReference?: string;
  /**
   * Payment hash of a swap attempt this order already has in flight. Create
   * mode reopens it after prepare instead of showing the method grid; a hash
   * the server will not serve is ignored.
   */
  readonly resumePaymentHash?: string;
  readonly resumePaymentRail?: "lightning" | "swap";
  /**
   * Emitted as the element's `refund-only` attribute: only the refund screens
   * of the swap attempt `resumePaymentHash` names, and nothing when no refund
   * is owed. See `CheckoutComponentProps.refundOnly`.
   */
  readonly refundOnly?: boolean;
  /**
   * Does a payer who closes this tab have a URL that brings them back? Emitted
   * in every mode, because the refund screen it governs shows in every mode.
   */
  readonly resumable?: boolean;
  /**
   * Base URL of an external bolt11 decoder. Omitted (the default), the element
   * renders no "Decode" link and the invoice is never sent to a third party.
   */
  readonly decodeLinkUrl?: string;
  /** False renders the snapshot without status polling (no POST /payments/check). */
  readonly polling?: boolean;
  /** Status poll cadence in milliseconds; defaults to OPENRECEIVE_DEFAULT_POLL_INTERVAL_MS. */
  readonly pollIntervalMs?: number;
}

export interface ThemeToggleElementAttributeOptions {
  readonly rootSelector?: string;
  readonly checkoutSelector?: string;
  readonly defaultTheme?: ThemePreference;
  readonly storageKey?: string;
}

export type CheckoutElementAttributeName =
  (typeof OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES)[keyof typeof OPENRECEIVE_CHECKOUT_ELEMENT_ATTRIBUTES];

export type CheckoutElementAttributes = Partial<Record<CheckoutElementAttributeName, string>>;

export type ThemeToggleElementAttributeName =
  (typeof OPENRECEIVE_THEME_TOGGLE_ELEMENT_ATTRIBUTES)[keyof typeof OPENRECEIVE_THEME_TOGGLE_ELEMENT_ATTRIBUTES];

export type ThemeToggleElementAttributes = Partial<Record<ThemeToggleElementAttributeName, string>>;

export interface CheckoutElementEventHandlers {
  readonly onCopy?: (event: Event) => void;
  readonly onState?: (event: Event) => void;
  readonly onSettled?: (event: Event) => void;
  readonly onProviderCopy?: (event: Event) => void;
  readonly onStartOver?: (event: Event) => void;
  readonly onError?: (event: Event) => void;
}

export type CheckoutElementListeners = Partial<
  Record<CheckoutElementEventName, (event: Event) => void>
>;

export interface CheckoutShellOptions
  extends Omit<CheckoutElementAttributeOptions, "theme">,
    CheckoutElementEventHandlers,
    StoredThemeModelOptions {
  readonly rootSelector?: string;
  readonly checkoutSelector?: string;
  /**
   * When false, omit the package theme toggle and do not stamp `data-theme` on the
   * shell root or checkout. The checkout inherits from an ancestor `[data-theme]`
   * (e.g. React `ThemeScope`). Default true for standalone embeds.
   */
  readonly themeToggle?: boolean;
}

export interface CheckoutShellCheckoutBinding {
  readonly tagName: typeof OPENRECEIVE_CHECKOUT_ELEMENT_TAG_NAME;
  readonly attributes: CheckoutElementAttributes;
  readonly listeners: CheckoutElementListeners;
}

export interface CheckoutShellThemeToggleBinding {
  readonly tagName: typeof OPENRECEIVE_THEME_TOGGLE_ELEMENT_TAG_NAME;
  readonly attributes: ThemeToggleElementAttributes;
}

export interface CheckoutShellModel {
  readonly theme: ThemeModel;
  readonly rootAttributes: CheckoutShellRootAttributes;
  readonly checkout: CheckoutShellCheckoutBinding;
  readonly themeToggle: CheckoutShellThemeToggleBinding | null;
}

export interface CheckoutElementTarget extends ThemeAttributeTarget {
  addEventListener(name: string, listener: (event: Event) => void): void;
}

export interface CheckoutElementDocument {
  createElement(tagName: string): HTMLElement;
}

export interface CreateOpenReceiveThemeToggleElementOptions
  extends ThemeToggleElementAttributeOptions {
  readonly document?: CheckoutElementDocument;
}

export interface CreateCheckoutShellOptions extends CheckoutShellOptions {
  readonly document?: CheckoutElementDocument;
  readonly root?: ThemeAttributeTarget | null;
}

export interface CheckoutShellElements {
  readonly theme: ThemeModel;
  readonly rootAttributes: CheckoutShellRootAttributes;
  readonly checkout: HTMLElement;
  readonly themeToggle: HTMLElement | null;
}

/**
 * The ONE derived view of a checkout: a snapshot plus a clock, flattened onto
 * the attempt the payer is looking at, with the phase machine's verdict and the
 * labels the UI prints. Produced only by `createCheckoutState`.
 *
 * It extends {@link CheckoutStateLabels}, so the labels ship with the state —
 * including in the `openreceive-state` CustomEvent's `detail.state`.
 */
export interface CheckoutState extends CheckoutStateLabels {
  readonly checkout_id: string;
  readonly reference: string;
  readonly invoice_id: string;
  readonly invoice: string;
  readonly rail: "lightning" | "swap" | "checkout_lock";
  readonly lightning_uri: string;
  readonly payment_hash?: string;
  readonly amount_msats?: number;
  readonly fiat_quote?: CheckoutInvoiceSnapshot["fiat_quote"];
  readonly transaction_state: string;
  readonly workflow_state: string;
  readonly expires_at?: number;
  readonly expires_in_seconds?: number;
  readonly phase: CheckoutPhase;
  readonly settled: boolean;
  readonly terminal: boolean;
  readonly paid: boolean;
  readonly settled_at?: number;
  readonly swap?: CheckoutInvoiceSwapSnapshot;
}

export interface CheckoutStatusModelInput {
  readonly phase?: CheckoutPhase;
  readonly waiting?: boolean;
  readonly expires_in_seconds?: number;
}

export interface CheckoutStatusModel {
  readonly phase: CheckoutPhase;
  readonly waiting: boolean;
  readonly title: string;
  readonly detail: string;
  readonly countdownPrefix: string;
  readonly expires_in_seconds?: number;
  readonly countdownLabel?: string;
}

export type CheckoutStatusRefresh = (reference: string) => Promise<CheckoutSnapshot | null>;

export interface RequestCheckoutOptions extends RequestCheckoutBaseOptions {
  /**
   * The snapshot already on screen — normally what {@link prepareCheckout}
   * returned, or the running snapshot after an earlier attempt.
   *
   * `POST /checkouts` answers with the minted bolt11 alone; it does NOT carry
   * the warmed `payment_methods` catalog that prepare returned. Without this,
   * minting Lightning ERASES the method list a picker renders from: the payer
   * selects Bitcoin, changes their mind, and the swap options are gone.
   * Passing the previous snapshot folds the mint into it, keeping
   * `payment_methods` and any sibling attempts.
   */
  readonly previous?: CheckoutSnapshot;
}

/**
 * `prepareCheckout` posts only the order id — it locks the amount and lists
 * payment methods without minting — so there is no memo or metadata to carry.
 */
export type PrepareCheckoutOptions = Pick<
  RequestCheckoutBaseOptions,
  "prefix" | "reference" | "fetch" | "headers" | "csrfHeader" | "signal"
>;

export interface RequestCheckoutBaseOptions {
  readonly signal?: AbortSignal;
  /**
   * Base path the shipped router is mounted at (e.g. `/openreceive`). The create and
   * prepare routes are derived from it — see {@link checkoutRoutes}. It is required
   * because it is the only URL input: there is no per-route override.
   */
  readonly prefix: string;
  readonly reference: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * Header name the page's `<meta name="csrf-token">` value is sent under.
   * Default `X-CSRF-Token` (Rails, Laravel); Django reads `X-CSRFToken`,
   * WordPress REST reads `X-WP-Nonce`. The meta tag name itself is fixed.
   */
  readonly csrfHeader?: string;
  readonly memo?: string;
  readonly metadata?: Record<string, unknown>;
}

export interface CreateOpenReceiveStatusFetcherOptions {
  /**
   * Base path the shipped router is mounted at. The fetcher polls
   * `${prefix}/payments/check` and reads live swap state from
   * `${prefix}/swaps/status` — see {@link checkoutRoutes}.
   */
  readonly prefix: string;
  readonly snapshot: CheckoutSnapshot;
  readonly fetch?: typeof globalThis.fetch;
  readonly headers?: Readonly<Record<string, string>>;
  /** Header name the page's `<meta name="csrf-token">` is sent under; default `X-CSRF-Token`. */
  readonly csrfHeader?: string;
}

export interface CheckoutWatcherOptions {
  readonly snapshot: CheckoutSnapshot;
  readonly refreshStatus?: CheckoutStatusRefresh;
  readonly pollIntervalMs?: number;
  /** Clock returning unix **seconds** ({@link UnixSeconds}), not milliseconds. */
  readonly now?: () => UnixSeconds;
  readonly setInterval?: typeof globalThis.setInterval;
  readonly clearInterval?: typeof globalThis.clearInterval;
  readonly logger?: BrowserLoggerOption;
  readonly onState: (state: CheckoutState) => void;
  readonly onSnapshot?: (snapshot: CheckoutSnapshot) => void;
  readonly onError?: (error: unknown) => void;
}

export interface CheckoutControllerOptions extends Omit<CheckoutWatcherOptions, "onState"> {
  readonly onState?: (state: CheckoutState) => void;
  /**
   * Base path the shipped router is mounted at. Omitted, the controller does no
   * status polling of its own — pass `refreshStatus` instead, or nothing at all
   * to render a snapshot without polling.
   */
  readonly prefix?: string;
  /**
   * False renders the snapshot without a status fetcher of its own. `prefix`
   * still names the mount, so the swap-refund calls keep working — polling and
   * "where the routes live" are two questions.
   */
  readonly polling?: boolean;
  readonly fetch?: typeof globalThis.fetch;
  readonly statusHeaders?: Readonly<Record<string, string>>;
  /**
   * Header name the page's `<meta name="csrf-token">` is sent under, on the
   * status poll and the swap refund calls alike. Default `X-CSRF-Token`.
   */
  readonly csrfHeader?: string;
  readonly clipboard?: Pick<Clipboard, "writeText">;
}

/**
 * The two-step swap refund, and the staging that makes it survive polling. The
 * controller implements it; a renderer that is handed one (React's
 * `PaymentWizard`) takes exactly this much of it.
 */
export interface SwapRefundStaging {
  /**
   * Step one: post `/swaps/status` and hold the address the payer typed so the
   * panel can show it back for confirmation. It touches no refund route —
   * nothing is submitted until {@link confirmSwapRefund}.
   *
   * The staged address is folded into every later snapshot, so polling cannot
   * wipe what the payer is reviewing. `attemptId` is
   * `SwapDisplayModel.attemptId`; the payment hash is resolved from the
   * snapshot already in hand.
   */
  stageSwapRefund(options: {
    readonly attemptId: string;
    readonly refundAddress: string;
  }): Promise<CheckoutInvoiceSnapshot>;
  /** Step two: the only call that posts `/swaps/refunds`. */
  confirmSwapRefund(options: {
    readonly attemptId: string;
    readonly refundAddress: string;
  }): Promise<CheckoutInvoiceSnapshot>;
  /**
   * Drop the staged address. The payer leaving the swap for Lightning is the one
   * exit that is not a submitted refund.
   */
  clearSwapRefundStaging(): void;
}

export interface CheckoutController extends SwapRefundStaging {
  start(): CheckoutState;
  stop(): void;
  getState(): CheckoutState | undefined;
  reloadState(): Promise<CheckoutState>;
  /**
   * Stop all timers and mark the checkout `cancelled`: the returned state (and
   * every later `getState()`) carries the terminal `cancelled` phase.
   */
  cancel(): CheckoutState;
  copyInvoice(): Promise<void>;
}

export interface CreateCheckoutStateOptions {
  /**
   * Unix timestamp in **seconds** ({@link UnixSeconds}) the expiry clock is
   * measured against; defaults to the current time. Milliseconds
   * (`Date.now()`) throw a RangeError — see the type.
   */
  readonly now?: UnixSeconds;
  readonly logger?: BrowserLoggerOption;
  /**
   * How this state was produced. Controls which browser log events fire:
   * - `create` (default): `checkout.state.created`
   * - `refresh`: `checkout.state.refreshed` plus `swap.state.changed` when swap fields move
   * - `countdown`: no log (avoids per-second spam from the expiry ticker)
   */
  readonly source?: "create" | "refresh" | "countdown";
  /** Prior checkout state; used with `source: "refresh"` to emit swap transition audits. */
  readonly previousState?: CheckoutState;
}

export type PaymentMethod = "bitcoin";
export type ThemePreference = "light" | "dark" | "system";
export type ResolvedTheme = "light" | "dark";

export interface PaymentMethodOption {
  readonly id: PaymentMethod;
  readonly title: string;
  readonly detail: string;
}

export interface ParseOpenReceiveOptionalIntegerOptions {
  readonly label?: string;
}

export interface ThemeModelOptions {
  readonly systemDark?: boolean;
}

export interface ThemeStorageOptions {
  readonly storage?: Storage;
  readonly storageKey?: string;
}

export interface ReadThemePreferenceOptions extends ThemeStorageOptions {
  readonly defaultTheme?: ThemePreference;
}

export interface StoredThemeModelOptions extends ReadThemePreferenceOptions, ThemeModelOptions {}

export interface ThemeAttributeTarget {
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
}

export interface ThemeLabelTarget {
  textContent: string | null;
}

export interface ThemeControlTargets {
  readonly root?: ThemeAttributeTarget | null;
  readonly checkout?: ThemeAttributeTarget | null;
  readonly toggle?: ThemeLabelTarget | null;
}

export interface ThemeModel {
  readonly theme: ThemePreference;
  readonly resolvedTheme: ResolvedTheme;
  readonly nextTheme: ThemePreference;
  readonly toggleLabel: string;
  readonly attributes: {
    readonly "data-theme": ResolvedTheme;
    readonly "data-openreceive-theme": ResolvedTheme;
  };
  readonly checkoutElementAttributes: {
    readonly theme: ResolvedTheme;
  };
}

/**
 * What the Vue/Svelte/Angular shell `<section>` carries: the stylesheet scope
 * marker always (see OPENRECEIVE_STYLE_ROOT_ATTRIBUTE in dom-contract.ts), the
 * theme stamp only when the shell owns the theme.
 */
export type CheckoutShellRootAttributes = Partial<ThemeModel["attributes"]> & {
  readonly "data-openreceive-root": "";
};

export interface PaymentWizardRequest {
  readonly selectedMethod: PaymentMethod | null;
  readonly selectedBitcoinRoute?: string | null;
}

export interface PaymentWizardSelection {
  readonly selectedMethod: PaymentMethod | null;
  readonly selectedBitcoinRoute: string | null;
}

export type PaymentWizardSelectionAction =
  | {
      readonly type: "select_method";
      readonly method: PaymentMethod;
    }
  | {
      readonly type: "change_method";
    }
  | {
      readonly type: "change_route";
    }
  | {
      readonly type: "select_route";
      readonly route: string;
    };

export interface PaymentWizardState {
  readonly selectedRouteId: string | null;
  readonly routes: readonly PaymentWizardRoute[];
}

export interface PaymentWizardModel {
  readonly selection: PaymentWizardSelection;
  readonly wizard: PaymentWizardState;
  readonly routeAssets: readonly AssetIndexEntry[];
  readonly selectedRoute: string | null;
}

export interface PaymentWizardControllerOptions {
  readonly selection?: PaymentWizardSelection;
  readonly onSelection?: (selection: PaymentWizardSelection) => void;
}

export interface PaymentWizardController {
  getSelection(): PaymentWizardSelection;
  getModel(): PaymentWizardModel;
  update(action: PaymentWizardSelectionAction): PaymentWizardSelection;
  selectMethod(method: PaymentMethod): PaymentWizardSelection;
  changeMethod(): PaymentWizardSelection;
  selectRoute(route: string): PaymentWizardSelection;
}

export interface WizardRouteAssetDisplay {
  readonly id: string;
  readonly label: string;
  readonly subtitle: string;
  /** The icon as a `data:` URI. */
  readonly icon: string;
  /** The key behind `icon`, into `paymentIconSvgs` for a renderer drawing it inline. */
  readonly iconId: PaymentIconId;
  readonly selected: boolean;
}

export interface WizardProviderTutorialDisplay {
  readonly index: number;
  readonly path: string;
  /**
   * The screenshot as a `data:` URI, or `undefined` until
   * `loadPayTutorialImages()` has resolved (the caption renders alone until then).
   */
  readonly image: string | undefined;
  readonly caption: string;
}

export interface WizardProviderDisplay {
  readonly id: string;
  readonly name: string;
  readonly kind: string;
  readonly url: string;
  /** The wallet logo as a `data:` URI. */
  readonly icon: string;
  readonly tutorials: readonly WizardProviderTutorialDisplay[];
  readonly copyLabel: string;
  readonly copiedLabel: string;
  readonly openLabel: string;
}

export interface WizardRouteDisplay {
  readonly key: string;
  readonly title: string;
  readonly subtitle: string;
  /**
   * The providers to draw — every one the route has, or the first
   * `providerPreviewLimit` of them.
   */
  readonly providers: readonly WizardProviderDisplay[];
  /**
   * How many the route has in total, before any preview limit. The registry
   * carries ~37 wallets for Lightning, so a host that renders them beside a QR
   * needs a limit and a "show all N" affordance; this is the N, and
   * {@link WizardRouteDisplay.providers}.length is what it is showing.
   */
  readonly providerCount: number;
}

/**
 * One display row for post-settlement transaction details. Values are already
 * formatted for UI; `copyValue` is the full string when the display value is truncated.
 * Never includes NWC secrets — those are not part of checkout public state.
 * Optional `href` is a block-explorer or Lightning invoice decode link.
 */
export interface TransactionDetailRow {
  readonly label: string;
  readonly value: string;
  readonly copyValue?: string;
  readonly href?: string;
  readonly hrefLabel?: string;
}

export interface TransactionDetailsInput {
  readonly reference?: string;
  readonly checkout_id?: string;
  readonly invoice_id?: string;
  readonly invoice?: string | null;
  readonly rail?: "lightning" | "swap" | "checkout_lock";
  readonly payment_hash?: string;
  readonly amount_msats?: number;
  readonly fiat_quote?: CheckoutInvoiceSnapshot["fiat_quote"];
  readonly transaction_state?: string;
  readonly workflow_state?: string;
  readonly expires_at?: number;
  readonly settled_at?: number;
  readonly swap?: CheckoutInvoiceSwapSnapshot;
  /**
   * Base URL of a host-chosen bolt11 decoder. Omitted (the default), the
   * Lightning invoice row carries no decode link and the invoice is never
   * handed to a third party.
   */
  readonly decodeLinkUrl?: string;
}
