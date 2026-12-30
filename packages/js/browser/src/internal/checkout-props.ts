// The create/snapshot prop surface every OpenReceive checkout component
// exposes, and the boundary check that reads it. It lives in the browser
// package because that is the floor all of them share: React renders the
// checkout itself (docs/internal/wrapper-parity.md), so it must not reach into
// @openreceive/elements for a prop contract the element wrappers also use.
//
// Prop names, defaults, and per-mode applicability are the shared contract in
// docs/internal/wrapper-parity.md; tests/wrapper-parity.test.mjs enforces it
// against the shipped source of all four framework packages.

import type { CheckoutSnapshot, ThemePreference } from "./checkout-types.ts";

/**
 * The flat prop surface of an OpenReceive checkout component. Every framework
 * package derives its props from this — directly (React, Vue) or by declaring
 * the same names because its prop syntax cannot be generated from a type
 * (Svelte, Angular). Framework-only additions (React's component/class-name
 * slots, the element wrappers' `options` escape hatch) sit beside it.
 */
export interface CheckoutComponentProps {
  /** Snapshot mode: render this checkout directly. */
  readonly checkout?: CheckoutSnapshot;
  /** Create mode: the component creates the checkout for this reference, then renders and polls. */
  readonly reference?: string;
  /**
   * Base path the shipped router is mounted at. Default `/openreceive`. The ONLY
   * URL input: create, prepare, payment-check and the four swap routes are all
   * derived from it (see `checkoutRoutes` in ./routes.ts).
   */
  readonly prefix?: string;
  /**
   * Header name the page's `<meta name="csrf-token">` value is sent under on
   * every request. Default `X-CSRF-Token`, which Rails and Laravel read;
   * Django's CsrfViewMiddleware reads `X-CSRFToken`, WordPress REST reads
   * `X-WP-Nonce`. The meta tag name is fixed — the host renders the token into
   * it — only the header name varies by framework.
   */
  readonly csrfHeader?: string;
  readonly paymentWizard?: boolean;
  /**
   * Base URL of an external bolt11 decoder. Omitted (the default), no "Decode" link is
   * rendered and the invoice is never sent to a third party.
   */
  readonly decodeLinkUrl?: string;
  /** Default true: the checkout owns `data-theme` and renders the package theme toggle. */
  readonly themeToggle?: boolean;
  readonly defaultTheme?: ThemePreference;
  readonly storageKey?: string;
  /** Create mode only: metadata sent with the create request. */
  readonly metadata?: Record<string, unknown>;
  /**
   * Create mode only. Opt into History API URL sync to `{resumePathPrefix}/{reference}`
   * (default `/checkout/:id`). Off by default — many hosts own routing themselves — and
   * skipped when `routeReference` is set. This controls URL mutation only; order-resume
   * data remains a host concern.
   */
  readonly syncUrl?: boolean;
  /** Create mode only. History API path prefix when `syncUrl` is set. Default `/checkout`. */
  readonly resumePathPrefix?: string;
  /**
   * Create mode only. Order id from the app router (e.g. Next.js). When set, the component
   * does not push/replace the URL itself.
   */
  readonly routeReference?: string;
  /**
   * Create mode only. The payment hash of a swap attempt this order already has
   * in flight, so the checkout REOPENS it instead of starting over.
   *
   * `/checkouts/prepare` returns no attempts, so a checkout rebuilt from a
   * reference alone opens on the payment-method grid — which is the wrong
   * screen for a payer who was told to bookmark a refund. Supply the hash your
   * application stored beside the order and the deposit (or its refund screen)
   * comes back exactly as they left it. A hash the server will not serve is
   * ignored: the payer lands on the method grid rather than an error.
   *
   * The HASH and not the asset, because `/swaps/status` selects one attempt
   * with no reuse test while re-selecting the asset re-serves the committed
   * attempt only until it expires. See docs/guides/swap-refunds.md.
   */
  readonly resumePaymentHash?: string;
  /** Rail of the remembered attempt; defaults to swap for existing integrations. */
  readonly resumePaymentRail?: "lightning" | "swap";
  /**
   * A mode of its own, with `reference` and `resumePaymentHash`: show ONLY
   * the refund screens of the swap attempt that hash names, for an order that
   * is not open for payment any more (paid through another attempt, cancelled,
   * or expired).
   *
   * The checkout asks `swaps/status` for that attempt and nothing else: no
   * prepare, no create, no payment check. It renders a refund to request, one
   * on its way, or one that was sent; for every other state, and when that
   * first request fails, it renders nothing, so the page looks as if the
   * component were not there. It never reports a payment (`onSettled`,
   * `onState`): the order's own checkout does that.
   *
   * Whoever can open the page can send a waiting refund to an address they
   * type, so render it only on a page the order's owner alone can open. See
   * docs/guides/swap-refunds.md.
   */
  readonly refundOnly?: boolean;
  /**
   * Does a payer who closes this tab have a URL that brings them back to this
   * checkout? It decides ONE thing: which of the two refund-return warnings the
   * swap deposit panel shows (`SwapDisplayModel.refundReturnLabel`). Telling a
   * payer to bookmark a page that will not bring them back is how a swap
   * deposit becomes unreachable, so the safe copy is the default.
   *
   * Unset, it is inferred from `syncUrl` / `routeReference` — both of which put
   * the order in the URL. Set it explicitly when the host owns a per-order
   * route the component cannot see, which is most snapshot-mode apps.
   */
  readonly resumable?: boolean;
}

/** Which props only do something in create mode (no `checkout` snapshot). */
const CREATE_MODE_ONLY_PROPS = [
  "metadata",
  "syncUrl",
  "resumePathPrefix",
  "routeReference",
  "resumePaymentHash",
  "resumePaymentRail",
] as const;

type CreateModeOnlyProp = (typeof CREATE_MODE_ONLY_PROPS)[number];

const warnedSnapshotModeProps = new Set<string>();

/**
 * What the check reads: the mode props plus the create-only ones, derived
 * from the list above so the names exist once. `refundOnly` is a mode prop:
 * with a snapshot it is refused, where a create-only prop is only ignored.
 */
export interface CheckoutPropsValidation
  extends Pick<CheckoutComponentProps, CreateModeOnlyProp | "reference" | "refundOnly"> {
  readonly framework: string;
  /** `null` as well as `undefined`: Angular binds an absent snapshot input as null. */
  readonly checkout?: CheckoutSnapshot | null;
  readonly warn?: (message: string) => void;
}

/**
 * Boundary check for the checkout components: without it the missing-mode failure surfaces
 * as a `TypeError` thrown from inside a computed/reactive statement (in Angular, on every
 * change-detection pass) rather than as one clear error where the props are read.
 */
export function validateCheckoutProps(props: CheckoutPropsValidation): void {
  const snapshot = props.checkout ?? null;
  // Refund-only is a mode of its own, checked first. Without the order and
  // the attempt it has nothing to ask the server about, and a snapshot beside
  // it is a second answer to which checkout this is.
  if (
    props.refundOnly === true &&
    (snapshot !== null ||
      props.reference === undefined ||
      props.reference.length === 0 ||
      props.resumePaymentHash === undefined ||
      props.resumePaymentHash.length === 0)
  ) {
    throw new TypeError(
      `${props.framework} Checkout refundOnly requires a reference and a resumePaymentHash, and no checkout snapshot.`,
    );
  }
  if (snapshot === null && (props.reference === undefined || props.reference.length === 0)) {
    throw new TypeError(
      `${props.framework} Checkout requires a checkout snapshot or a reference (create mode).`,
    );
  }
  if (snapshot === null) return;
  const ignored = CREATE_MODE_ONLY_PROPS.filter((name) => props[name] !== undefined);
  if (ignored.length === 0) return;
  const key = `${props.framework}:${ignored.join(",")}`;
  if (warnedSnapshotModeProps.has(key)) return;
  warnedSnapshotModeProps.add(key);
  const warn = props.warn ?? ((message: string) => globalThis.console?.warn?.(message));
  warn(
    `${props.framework} Checkout ignores ${ignored.join(", ")} in snapshot mode; ` +
      "those props only apply when the component creates the checkout from a reference.",
  );
}
