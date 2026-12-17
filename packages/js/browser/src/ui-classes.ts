/**
 * Shared daisyUI / Tailwind class strings for OpenReceive checkout UI.
 * Kept as string constants so Tailwind can scan them for the prebuilt stylesheet.
 */

export const orClasses = {
  /**
   * The drop-in's own box. It is a size QUERY CONTAINER (container-type: inline-size): every
   * `@sm:` / `@md:` / `@lg:` variant below keys on this element's inline size,
   * never on the viewport — the host decides how wide the checkout is, and a
   * 560px card on a 1280px page must lay out like a 560px screen. The rem
   * breakpoints are the viewport ones (see styles.source.css). daisyUI paints
   * the theme's base-100 on this root, so it pads and rounds itself too: a
   * painted surface with content flush against its edges is never right. No
   * container variant may appear on THIS string — a container cannot query
   * itself.
   */
  root: "grid gap-3 min-w-0 rounded-box p-4 @container/openreceive",
  /**
   * What the payer is buying, above the amount. Present only when the host
   * returned a `description` from its amount hook — the checkout renders the
   * total and never the order, so this is the one line of order context the
   * default path has.
   */
  orderDescription: "text-base font-semibold leading-snug m-0 min-w-0",
  paymentLayout:
    "grid gap-3 grid-cols-[auto_minmax(0,1fr)] gap-x-3 @md:gap-x-5 items-start min-w-0",
  paymentLayoutExpired: "grid gap-3 grid-cols-1 items-start min-w-0",
  lightningPane: "grid gap-2 items-start justify-items-start min-w-0",
  qr: "justify-self-start w-[min(148px,38cqw)] @md:w-[min(200px,36cqw)] [&_svg]:block [&_svg]:w-full [&_svg]:h-auto",
  satsDetail:
    "text-base-content/60 text-sm leading-snug text-balance justify-self-start max-w-[min(148px,38cqw)] @md:max-w-[min(200px,36cqw)]",
  invoiceTitle: "m-0 text-sm font-semibold leading-tight",
  paymentInfo: "grid gap-1.5 min-w-0 content-start",
  meta: "flex flex-wrap gap-1.5 items-center",
  metaItem: "badge badge-ghost badge-sm min-h-6",
  stateSettled: "badge badge-success badge-sm",
  statePending: "badge badge-ghost badge-sm",
  actions: "flex flex-wrap gap-2 justify-start",
  /**
   * Every button may grow when its label wraps (a long label in a narrow
   * column touched both borders at the fixed 40 px), and on a touch screen is
   * at least 44 px tall, the size a thumb hits reliably.
   */
  btn: "btn btn-outline h-auto min-h-10 py-1.5 pointer-coarse:min-h-11",
  btnGhost: "btn btn-ghost h-auto min-h-10 py-1.5 pointer-coarse:min-h-11",
  copyIcon: "shrink-0 size-4",
  themeToggle: "btn btn-outline btn-sm gap-2 justify-self-end",
  paymentStatus: "flex items-center gap-2.5 min-w-0",
  paymentStatusBody: "grid gap-0.5 min-w-0 flex-1",
  paymentStatusTitle: "text-base font-semibold leading-tight min-w-0",
  paymentStatusDetail: "text-base-content/60 text-sm leading-snug",
  spinner: "loading loading-spinner loading-md text-warning",
  /** Spinner on a primary button — inherit the button foreground, not the warning color. */
  continueSpinner: "loading loading-spinner loading-md shrink-0",
  settledIcon: "size-8 shrink-0 text-success",
  countdown: "text-base-content/60 text-sm",
  /**
   * A fixed width for the time: "10:00" is wider than "9:59", and a line that
   * fitted only after the first tick moved Copy invoice up 20 px under the
   * payer's thumb.
   */
  countdownStrong: "text-base-content font-semibold tabular-nums inline-block min-w-[5ch]",
  /** The spinner/notice body of the creating, minting and create-error screens; sits inside `root`, which pads. */
  creating: "grid gap-2 place-items-center",
  wizard: "overflow-hidden rounded-box border border-base-content/20 bg-base-200 grid gap-0",
  wizardHeader: "grid gap-0.5 p-3 @sm:px-5 @sm:py-4",
  wizardHeaderTitle: "text-lg font-bold m-0 @sm:text-xl",
  wizardHeaderSubtitle: "text-base-content/65 text-sm m-0 mt-0.5",
  wizardBody: "border-t border-base-content/15 grid gap-3 p-4 @sm:p-5",
  // Measure the space available to the tiles after all host and panel padding.
  // Keep the grid and its full-width network reveal on the same breakpoint.
  methodBody: "border-t border-base-content/15 grid gap-3 p-3 @sm:p-5 @container/methods",
  methodGrid:
    "grid grid-cols-1 items-stretch gap-2 @min-[18rem]/methods:grid-cols-2 @sm/openreceive:gap-3 @md/openreceive:grid-cols-3 @lg/openreceive:grid-cols-4",
  methodCardUnavailable:
    "flex h-full min-h-24 min-w-0 w-full flex-col items-center justify-start gap-1.5 rounded-box border border-base-content/20 bg-base-100 px-2.5 py-3 text-center text-base-content opacity-50 cursor-not-allowed shadow-sm",
  methodCurrenciesLoading:
    "col-span-full flex min-h-24 w-full flex-col items-center justify-center gap-2 rounded-box border border-dashed border-base-content/25 bg-base-100 px-2.5 py-3 text-center text-base-content/70 shadow-sm",
  methodCardReady:
    "flex h-full min-h-24 min-w-0 w-full flex-col items-center justify-start gap-1.5 rounded-box border border-base-content/20 bg-base-100 px-2.5 py-3 text-center text-base-content shadow-sm transition-colors hover:border-base-content/45 hover:bg-base-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary cursor-pointer",
  methodCardActiveBitcoin: "border-warning bg-warning/10 ring-1 ring-warning/50",
  methodCardActiveUsdt: "border-success bg-success/10 ring-1 ring-success/50",
  methodCardActiveUsdc: "border-info bg-info/10 ring-1 ring-info/50",
  methodCardActiveSol: "border-primary bg-primary/10 ring-1 ring-primary/50",
  methodCardActiveEth: "border-secondary bg-secondary/10 ring-1 ring-secondary/50",
  methodCardActiveDefault: "border-primary bg-primary/10 ring-1 ring-primary/50",
  methodIconWrap:
    "grid size-8 shrink-0 place-items-center overflow-hidden rounded-full @sm/openreceive:size-10",
  methodIcon: "size-8 aspect-square @sm/openreceive:size-10",
  methodTitle: "block whitespace-normal break-words font-bold text-sm @sm/openreceive:text-base",
  methodTitleWrap: "min-w-0 w-full text-center",
  methodDetail: "text-base-content/60 text-xs leading-snug",
  /**
   * The line under a tile's name: what the Bitcoin tile is, or the networks a
   * coin can arrive on. Visible at EVERY width — a grid of five bare coin names
   * is a grid of five questions, and the answer is one short line long.
   */
  methodTileDetail: "block whitespace-normal break-words text-xs leading-snug text-base-content/70",
  /** Limit / unavailable hint under a payment tile — visible at all breakpoints. */
  methodLimitHint: "block px-1 text-center text-xs leading-snug text-base-content/70",
  methodNetworkReveal: "rounded-box border border-base-content/20 bg-base-100 p-3",
  /**
   * Hidden only below 18rem, never by a bare `hidden`: a host page's own
   * `.hidden` (Tailwind v3, Bootstrap 3's `!important`, a theme's plain CSS) is
   * often unlayered and would beat any rule of ours that reveals it again.
   */
  methodNetworkRevealDesktop: "@max-[18rem]/methods:hidden",
  methodNetworkRevealMobile: "border-l border-base-content/30 pl-2 @min-[18rem]/methods:hidden",
  methodNetworkRevealMobileUsdt: "border-l border-success/40 pl-2 @min-[18rem]/methods:hidden",
  methodNetworkRevealMobileUsdc: "border-l border-info/40 pl-2 @min-[18rem]/methods:hidden",
  methodNetworkRevealAnim:
    "grid overflow-hidden transition-[grid-template-rows,opacity,margin] duration-200 ease-out motion-reduce:transition-none @min-[18rem]/methods:hidden",
  methodNetworkRevealAnimOpen: "mt-2 grid-rows-[1fr] opacity-100",
  methodNetworkRevealAnimClosed: "grid-rows-[0fr] opacity-0",
  methodNetworkRevealInner: "min-h-0 overflow-hidden",
  methodNetworkLayout:
    "grid gap-3 @lg/openreceive:grid-cols-[9rem_minmax(0,1fr)_minmax(8rem,auto)] @lg/openreceive:items-start",
  methodNetworkHeading: "break-words text-sm font-semibold text-base-content m-0",
  methodNetworkHint: "break-words mt-0.5 text-xs text-base-content/60 m-0",
  methodNetworkGrid:
    "grid grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))] gap-2 items-start",
  methodNetworkButton:
    "btn h-auto min-h-11 min-w-0 w-full flex-wrap justify-start gap-2 rounded-field border border-base-content/25 bg-base-100 px-3 py-2 text-sm text-base-content shadow-sm hover:border-base-content/45 hover:bg-base-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary",
  methodNetworkButtonUnavailable:
    "btn h-auto min-h-11 min-w-0 w-full flex-wrap justify-start gap-2 rounded-field border border-base-content/20 bg-base-100 px-3 py-2 text-sm text-base-content opacity-50 cursor-not-allowed shadow-sm pointer-events-none",
  methodNetworkLabel: "min-w-0 whitespace-normal break-words text-left",
  methodNetworkButtonActiveUsdt: "border-success bg-success/10 ring-1 ring-success/50",
  methodNetworkButtonActiveUsdc: "border-info bg-info/10 ring-1 ring-info/50",
  methodNetworkButtonActiveDefault: "border-primary bg-primary/10 ring-1 ring-primary/50",
  methodNetworkIcon: "size-6 shrink-0 aspect-square",
  methodNetworkCheck:
    "ml-auto grid size-5 place-items-center rounded-full bg-success text-[0.65rem] text-success-content",
  methodNetworkCheckUsdc:
    "ml-auto grid size-5 place-items-center rounded-full bg-info text-[0.65rem] text-info-content",
  methodNetworkSummary: "mt-2 flex flex-wrap items-center gap-1.5 text-xs text-base-content/65 m-0",
  methodNetworkSummaryIcon:
    "grid size-4 place-items-center rounded-full bg-success text-[0.65rem] text-success-content",
  methodNetworkSummaryIconUsdc:
    "grid size-4 place-items-center rounded-full bg-info text-[0.65rem] text-info-content",
  methodConfirmDesktop:
    "btn btn-primary h-auto min-h-11 min-w-0 w-full whitespace-normal break-words gap-2 px-2 py-2",
  /** The amount line stacked over Continue, in the network step's last column. */
  methodConfirmStack: "grid min-w-0 content-start gap-2",
  /**
   * A one-network coin's review step: the amount to send and Continue, in the
   * same box the network step uses. Nothing else belongs in it.
   */
  methodReviewLayout:
    "grid gap-2 @lg/openreceive:grid-cols-[minmax(0,1fr)_minmax(8rem,auto)] @lg/openreceive:items-center",
  /**
   * The amount line beside Continue ("≈ 0.0421 SOL"). One line of height is
   * held whether or not the quote has answered, so Continue does not move
   * under the payer's finger when the amount arrives. For the same reason the
   * type shrinks with the picker's width (`cqi` is 1% of `methodBody`) rather
   * than wrap: "≈ 12.35 USDT · Ethereum" stays on its one line on a phone.
   */
  methodEstimate:
    "m-0 flex min-h-7 min-w-0 flex-wrap items-center gap-2 text-[length:clamp(0.875rem,6.5cqi,1.125rem)] leading-7 font-bold tabular-nums text-base-content",
  /**
   * The same line when it is long ("≈ 1250.12 USDT · Ethereum"): the type
   * shrinks sooner, so the line still fits in a wide system font. In DejaVu
   * Sans, the default on many Linux desktops, those 25 characters are 282px
   * at full size and the line's box on a 320px phone is 233px; it wrapped, and
   * Continue dropped a line when the payer switched network. Chosen by
   * `methodEstimateClasses`; an ordinary line keeps `methodEstimate`.
   */
  methodEstimateLong:
    "m-0 flex min-h-7 min-w-0 flex-wrap items-center gap-2 text-[length:clamp(0.75rem,5.6cqi,1.125rem)] leading-7 font-bold tabular-nums text-base-content",
  /** The amount line's spinner while its quote is in flight: small and quiet. */
  methodEstimateSpinner: "loading loading-spinner loading-sm shrink-0 text-base-content/60",
  methodTile: "grid h-full min-w-0 content-start gap-0.5",
  breadcrumbs: "breadcrumbs text-sm pointer-coarse:[&_button]:min-h-11",
  breadcrumbCurrent: "font-bold",
  routePicker: "grid grid-cols-2 @md:grid-cols-4 gap-2",
  routeButton:
    "card card-border bg-base-100 grid gap-1.5 content-start min-h-[120px] p-2.5 text-left cursor-pointer hover:border-primary",
  routeButtonSelected:
    "card card-border bg-base-100 grid gap-1.5 content-start min-h-[120px] p-2.5 text-left border-primary ring-2 ring-primary/30",
  wizardResults: "grid gap-2.5",
  wizardEmpty: "alert",
  wizardRoute: "grid gap-3",
  wizardRouteHeading: "flex flex-wrap items-center gap-2",
  providerGrid: "grid grid-cols-1 @md:grid-cols-2 gap-2",
  providerCard:
    "card card-border bg-base-100 p-3 grid gap-2 items-center grid-cols-[minmax(0,1fr)_auto] @md:grid-cols-[minmax(0,1fr)_auto_auto] @md:gap-x-2 @md:gap-y-1",
  providerHeading: "flex gap-2 items-center min-w-0",
  providerIcon: "rounded size-7 shrink-0",
  /** Wraps rather than truncates: at 360 px "Cash App" was cut to "Cash …". */
  providerName: "font-semibold m-0 min-w-0 leading-tight wrap-break-word",
  providerKind: "text-base-content/60 text-sm m-0 justify-self-end text-right",
  providerActions: "col-span-2 flex w-full @md:col-span-1 @md:w-auto @md:justify-self-end",
  providerOpen: "btn btn-outline btn-sm w-full @md:w-auto pointer-coarse:min-h-11",
  swapActions: "grid gap-2.5 grid-cols-1 @md:grid-cols-3",
  swapAction: "grid gap-2",
  swapEstimate: "text-base-content/60 m-0 text-sm",
  swapWarning: "alert alert-warning text-sm",
  /**
   * The one warning that must be read, so its words take the theme's body
   * colour; the red stays in the fill, border and icon. A host theme's pale
   * error tint under error-coloured text measured 2.64:1.
   */
  swapNetworkWarning: "alert alert-error alert-soft text-sm items-start gap-3 text-base-content",
  /**
   * Same deposit heading on a rail whose address format pins both the chain and
   * the asset (`SwapDepositRisk` "pinned"): identical layout, no alarm colour
   * and no warning triangle. A red banner on every rail is read on none.
   */
  swapNetworkNotice: "alert alert-soft text-sm items-start gap-3",
  swapNetworkWarningIcon: "size-6 shrink-0 stroke-current text-error",
  swapNetworkWarningContent: "grid gap-1 min-w-0 w-full",
  swapNetworkWarningTitle: "font-bold m-0",
  swapNetworkWarningBody: "m-0",
  swapNetworkWarningEmphasis: "font-bold underline",
  swapProgress: "text-base-content/60 m-0",
  swapInstruction: "m-0 text-base-content text-base font-bold text-center @md:text-left",
  swapStart: "btn btn-outline",
  swapPanel: "grid gap-3",
  swapDepositLayout:
    "grid gap-3 @md:grid-cols-[auto_minmax(0,1fr)] @md:gap-x-5 @md:items-start min-w-0",
  swapDepositSide: "grid gap-3 min-w-0 content-start",
  swapHeading: "flex flex-wrap gap-2 items-center justify-between",
  /**
   * The heading on the three refund states. Same content as `swapHeading`, in
   * an alert: "Refund needed" is not a section title, it is the payer being
   * told their money did not go where they sent it for.
   */
  swapRefundHeading: "alert alert-error alert-soft items-start gap-3 text-left text-base-content",
  /**
   * The return callout, which sits ABOVE the refund form rather than under the
   * support details. It is the sentence that decides whether the payer can come
   * back at all, and a payer who has to leave for an address in another wallet
   * reads it before they go, not after they scroll past the form.
   *
   * Both refund callouts keep their colour in the fill, border and icon and
   * write their words in the body colour: warning-yellow and error-pink text on
   * their own pale tint measured 1.69 and 2.64:1 in the light theme.
   */
  swapRefundReturn: "alert alert-warning alert-soft items-start gap-3 text-left text-base-content",
  swapRefundReturnTitle: "font-bold m-0",
  swapRefundReturnBody: "m-0 font-semibold",
  swapHeadingTitle: "text-lg font-semibold",
  swapHeadingDetail: "text-base-content/60",
  swapQr: "block h-auto w-[min(208px,100%)]",
  /**
   * The white card the code sits on. A QR is only scannable against white, and a
   * bare code floating on the panel background reads as an artifact of the page
   * rather than the thing to point a phone at.
   */
  swapQrFrame:
    "grid place-items-center justify-self-center rounded-box border border-base-content/15 bg-white p-3 @md:justify-self-start [&_svg]:block [&_svg]:h-auto [&_svg]:w-[min(208px,100%)]",
  swapDetails: "grid gap-2 m-0",
  swapDetailsDt: "text-base-content/60 text-xs font-bold uppercase",
  swapDetailsDd: "grid gap-2 grid-cols-[minmax(0,1fr)_auto] items-center m-0",
  swapDetailsCode: "min-w-0 break-all font-mono text-sm",
  // Readonly select-all fields: keep the quiet resting border, suppress daisyUI's
  // focus outline+offset which otherwise reads as a double ring around selected text.
  swapDetailsInput:
    "input input-sm w-full min-w-0 font-mono text-sm outline-none! focus:outline-none! focus:outline-offset-0! pointer-coarse:min-h-11",
  swapDetailsActions: "flex flex-wrap gap-2 justify-end",
  detailCopy: "btn btn-sm btn-square btn-ghost pointer-coarse:size-11",
  swapDetailsLink: "btn btn-sm btn-outline pointer-coarse:min-h-11",
  swapBreakdown: "grid gap-2 rounded-box border border-base-content/15 bg-base-100 px-3 py-2.5",
  swapBreakdownTitle: "m-0 text-base-content/60 text-xs font-bold uppercase",
  swapBreakdownRows: "grid grid-cols-[1fr_auto] gap-x-3 gap-y-1.5 items-baseline m-0",
  swapWaitingTitle: "flex items-baseline justify-between gap-3 min-w-0",
  swapCountdown: "shrink-0 text-base-content font-semibold tabular-nums",
  swapBack: "btn btn-sm btn-outline justify-self-start pointer-coarse:min-h-11",
  swapSupport: "collapse collapse-arrow bg-base-200",
  swapSupportTitle: "collapse-title font-bold min-h-0 py-2",
  swapSupportContent: "collapse-content",
  transactionDetails: "collapse collapse-arrow bg-base-200",
  transactionDetailsTitle: "collapse-title font-bold min-h-0 py-2",
  transactionDetailsContent: "collapse-content",
  swapRefund: "grid gap-2 rounded-box border border-base-content/15 bg-base-100 px-3 py-2.5",
  /** Section titles inside a card: the breakdown, the refund form, the keep-this note. */
  swapSectionTitle: "m-0 text-base-content/60 text-xs font-bold uppercase tracking-wide",
  swapRefundReason: "m-0 text-base-content/60 text-sm",
  /** Holds a refund address, which has no break opportunity: wrap it anywhere. */
  swapRefundInstruction: "m-0 text-sm wrap-anywhere",
  /**
   * What the provider says about the money — sent, expected, coming back — as a
   * quiet fact table. Not copy rows: nobody pastes "0.04 SOL" anywhere, and a
   * column of copy buttons on the worst screen in the flow reads as four more
   * things to do.
   */
  swapFacts: "grid gap-1.5 rounded-box border border-base-content/15 bg-base-100 px-3 py-2.5 m-0",
  swapFactsRow: "grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-3",
  swapFactsLabel: "text-base-content/60 text-sm m-0",
  swapFactsValue: "text-sm m-0 tabular-nums",
  /**
   * The way back into this payment, on every screen and not only the refund
   * one. A payer with no account has nothing else that reaches this page again,
   * and the moment to copy it is BEFORE the deposit goes wrong.
   */
  keepOrder: "grid gap-1.5 rounded-box border border-base-content/15 bg-base-100 px-3 py-2.5",
  keepOrderBody: "m-0 text-base-content/60 text-sm",
  /**
   * The field's edge is 3:1 against the card in both themes (WCAG 1.4.11);
   * daisyUI's resting 20% border was 1.53:1 on white. The invalid field and its
   * error line use the error colour pulled halfway to the body text, which
   * stays red and reads at 4.5:1 on light and dark alike.
   */
  swapRefundInput: "input input-bordered w-full border-base-content/55 pointer-coarse:min-h-11",
  swapRefundInputInvalid:
    "input input-bordered input-error w-full border-[color-mix(in_oklab,var(--color-error)_55%,var(--color-base-content))] pointer-coarse:min-h-11",
  swapRefundError:
    "m-0 text-sm font-semibold text-[color:color-mix(in_oklab,var(--color-error)_55%,var(--color-base-content))]",
  /** Body colour, not warning-yellow: yellow text on white is 1.76:1. */
  swapRefundHint: "m-0 text-base-content text-sm",
  /** The refund address field and its (screen-reader) label, as one block. */
  swapRefundField: "grid gap-1",
  /**
   * Text a screen reader reads and a sighted payer does not need: the refund
   * field's label (the placeholder and the lines above it already say it) and
   * the checkout's announcer for countdown marks and swap status changes.
   */
  srOnly: "sr-only",
  /** The one action on an expired swap: a new deposit address for the same coin. */
  swapNewAddress: "btn btn-primary h-auto min-h-11 w-full whitespace-normal",
  tutorialModal: "modal modal-open",
  tutorialBox: "modal-box grid gap-2 p-4 max-w-[min(440px,100%)] max-h-[calc(100dvh-1rem)]",
  tutorialHeader: "flex gap-2 items-center justify-between",
  tutorialTitle:
    "flex items-center gap-2.5 min-w-0 [&>h3]:m-0 [&>h3]:text-base [&>h3]:font-semibold",
  tutorialHeaderLogo: "size-7 rounded shrink-0",
  tutorialClose: "btn btn-sm btn-square btn-ghost pointer-coarse:size-11",
  tutorialCopy: "btn btn-outline btn-sm justify-self-start pointer-coarse:min-h-11",
  /** Step 1 is the biggest thing in the dialog: a payer who skips it has nothing to paste. */
  tutorialCopyStep:
    "btn btn-primary btn-lg h-auto min-h-14 py-2 w-full justify-start gap-2 text-left whitespace-normal",
  /** A finished copy drops back to row size, with green text so it reads as done. */
  tutorialCopyStepDone:
    "btn btn-ghost btn-sm h-auto min-h-8 py-1 w-full justify-start gap-2 text-left font-semibold whitespace-normal text-success",
  /** A fixed height, so every step's picture takes the same room. */
  tutorialFrame:
    "relative overflow-hidden rounded-box border border-base-content/20 bg-base-200 h-[min(30vh,260px)] mt-1",
  tutorialImage: "absolute inset-0 size-full object-contain",
  tutorialSteps: "m-0 p-0 grid gap-2 list-none",
  tutorialStep: "flex items-center gap-2 py-1 font-semibold text-sm",
  /** The wallet steps wait for the copy. */
  tutorialStepLocked: "flex items-center gap-2 py-1 text-sm opacity-40",
  tutorialStepNumber:
    "inline-grid place-items-center size-5 shrink-0 rounded-full bg-base-content/10 text-xs font-semibold",
  tutorialDone: "btn btn-primary w-full",
} as const;
