// Keyboard focus across the checkout's steps, shared by the custom element and
// the React checkout so both move it the same way.

import { OPENRECEIVE_CHECKOUT_DATA_ATTRIBUTES } from "./dom-contract.ts";

const STEP_SELECTOR = `[${OPENRECEIVE_CHECKOUT_DATA_ATTRIBUTES.step}]`;

/**
 * Hand focus to the new step's heading or primary action, once the screen has
 * moved to a different step.
 *
 * A step is marked by `data-openreceive-step` on the element that should take
 * focus; its value names the step (the swap's state and attempt, the refund
 * review or confirmation). Pressing Continue, Review refund address or New
 * payment address replaces the button that held focus, and the browser drops
 * focus to the top of the page: a keyboard or screen-reader payer starts over
 * from the shop's header with no idea the screen changed.
 *
 * Focus moves only when `focusWasInside` (the payer was working in the
 * checkout) and the step's name differs from `previousStep`. A poll that only
 * redraws the same step, or a checkout that changes while the payer is
 * elsewhere on the page, never takes focus. Returns the step now on screen, to
 * pass back as `previousStep` next time.
 */
export function focusCheckoutStep(
  root: ParentNode,
  previousStep: string | undefined,
  focusWasInside: boolean,
): string | undefined {
  const target = root.querySelector<HTMLElement>(STEP_SELECTOR);
  const step = target?.getAttribute(OPENRECEIVE_CHECKOUT_DATA_ATTRIBUTES.step) ?? undefined;
  if (target === null || target === undefined || step === previousStep || !focusWasInside) {
    return step;
  }
  if (!target.matches("button, a, input, select, textarea") && !target.hasAttribute("tabindex")) {
    target.setAttribute("tabindex", "-1");
  }
  target.focus({ preventScroll: false });
  return step;
}
