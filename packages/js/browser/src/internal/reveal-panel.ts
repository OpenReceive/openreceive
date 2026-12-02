// Bring the panel a coin tile just opened into view, shared by the React
// checkout and the custom element so both behave alike.
//
// Found on video on 2026-12-01 (0.6.6): on a 1280x800 window, tapping USDT on
// a $5 order opened "Choose USDT network" under the coin tiles, below the
// fold, and nothing scrolled. A payer who does not scroll saw nothing happen.

/** The longest the reveal waits for an opening animation before it measures. */
const REVEAL_ANIMATION_LIMIT_MS = 400;

/** Input that means the payer is moving the page themselves. */
const PAYER_SCROLL_EVENTS = ["wheel", "touchmove", "keydown"] as const;

/** Sub-pixel layout leaves edges a fraction of a pixel out; that is in view. */
const EDGE_TOLERANCE_PX = 1;

/**
 * After a coin tile opens its panel (the network chooser, or a one-network
 * coin's amount and Continue), scroll that panel into view if the payer cannot
 * see all of it. Call it from the tile's click; it measures once the new
 * markup is laid out, on the next frame and after any opening transition.
 *
 * - `root` is the checkout's own tree (its shadow root, or the React
 *   checkout's root element) and `panelId` the tile's `aria-controls`. The
 *   panel is found again at measuring time, because the custom element
 *   rebuilds its tree on render. Each renderer draws the panel twice, under
 *   the tile and under the grid, and CSS shows one: the one with a box wins.
 * - Nothing scrolls when the panel is already fully on screen, in the window
 *   and in every scrolling box around it (a shop's dialog, for one).
 * - `scrollIntoView({ block: "nearest" })` moves each of those boxes, the
 *   window last, only as far as the panel needs; a panel taller than the
 *   screen is aligned by its top, so its heading shows.
 * - Smooth unless the payer asked for reduced motion.
 * - Focus stays where it is: on the tile, which says `aria-expanded` and
 *   points at the panel with `aria-controls`.
 * - A wheel, touch drag or key press before the reveal runs cancels it: the
 *   page never pulls against a payer who is already scrolling.
 *
 * Returns a cancel function, for a tile opened again or a checkout removed
 * before the reveal ran.
 */
export function revealOpenedPanel(root: ParentNode, panelId: string): () => void {
  const view = documentOf(root)?.defaultView;
  if (view === null || view === undefined || typeof view.requestAnimationFrame !== "function") {
    return () => {};
  }
  let done = false;
  let frame = 0;
  let timer: number | undefined;
  const listenerOptions = { capture: true, passive: true } as const;
  const finish = () => {
    if (done) return;
    done = true;
    view.cancelAnimationFrame(frame);
    if (timer !== undefined) view.clearTimeout(timer);
    for (const type of PAYER_SCROLL_EVENTS) {
      view.removeEventListener(type, finish, listenerOptions);
    }
  };
  for (const type of PAYER_SCROLL_EVENTS) {
    view.addEventListener(type, finish, listenerOptions);
  }

  const reveal = () => {
    if (done) return;
    const panel = findShownPanel(root, panelId);
    finish();
    if (panel === undefined || typeof panel.scrollIntoView !== "function") return;
    if (isFullyInView(panel, view)) return;
    const reduceMotion = view.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
    panel.scrollIntoView({
      block: "nearest",
      inline: "nearest",
      behavior: reduceMotion ? "auto" : "smooth",
    });
  };

  frame = view.requestAnimationFrame(() => {
    if (done) return;
    const panel = findShownPanel(root, panelId);
    if (panel === undefined) {
      finish();
      return;
    }
    // The React tile's panel grows open with a CSS transition; until it ends,
    // the box around it clips it. Measure the opened size, not a sliver.
    const opening = runningAnimations(panel);
    if (opening.length === 0) {
      reveal();
      return;
    }
    timer = view.setTimeout(reveal, REVEAL_ANIMATION_LIMIT_MS);
    void Promise.all(opening.map((animation) => animation.finished.catch(() => undefined))).then(
      reveal,
    );
  });
  return finish;
}

function documentOf(root: ParentNode): Document | null {
  if ("defaultView" in root) return root as Document;
  return (root as Node).ownerDocument;
}

/** The copy of the panel CSS shows: the one with a layout box. */
function findShownPanel(root: ParentNode, panelId: string): HTMLElement | undefined {
  for (const element of Array.from(root.querySelectorAll("[id]"))) {
    if (element.id !== panelId || !element.isConnected) continue;
    if (element.getClientRects().length > 0) return element as HTMLElement;
  }
  return undefined;
}

/** Transitions still running on the panel or the boxes it sits in, within its own tree. */
function runningAnimations(panel: HTMLElement): Animation[] {
  const running: Animation[] = [];
  for (let node: Element | null = panel; node !== null; node = node.parentElement) {
    if (typeof node.getAnimations !== "function") return running;
    for (const animation of node.getAnimations()) {
      if (animation.playState === "running") running.push(animation);
    }
  }
  return running;
}

/**
 * Whether every edge of `element` is on screen: inside the visual viewport and
 * inside each ancestor that clips (any `overflow` other than `visible`),
 * crossing shadow roots on the way up.
 */
function isFullyInView(element: HTMLElement, view: Window): boolean {
  const rect = element.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return true;
  const viewport = view.visualViewport;
  const top = viewport?.offsetTop ?? 0;
  const left = viewport?.offsetLeft ?? 0;
  const bottom = top + (viewport?.height ?? view.innerHeight);
  const right = left + (viewport?.width ?? view.innerWidth);
  if (!contains({ top, left, bottom, right }, rect)) return false;
  for (let node = composedParent(element); node !== null; node = composedParent(node)) {
    if (node === element.ownerDocument.documentElement || node === element.ownerDocument.body) {
      continue;
    }
    const style = view.getComputedStyle(node);
    if (style.overflowX === "visible" && style.overflowY === "visible") continue;
    if (!contains(node.getBoundingClientRect(), rect)) return false;
  }
  return true;
}

function composedParent(node: Element): Element | null {
  if (node.parentElement !== null) return node.parentElement;
  const root = node.getRootNode();
  return "host" in root ? (root as ShadowRoot).host : null;
}

function contains(
  box: {
    readonly top: number;
    readonly left: number;
    readonly bottom: number;
    readonly right: number;
  },
  rect: DOMRect,
): boolean {
  return (
    rect.top >= box.top - EDGE_TOLERANCE_PX &&
    rect.left >= box.left - EDGE_TOLERANCE_PX &&
    rect.bottom <= box.bottom + EDGE_TOLERANCE_PX &&
    rect.right <= box.right + EDGE_TOLERANCE_PX
  );
}
