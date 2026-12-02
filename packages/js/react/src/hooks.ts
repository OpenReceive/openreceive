import {
  createTickingValueController,
  createTransientFeedbackController,
  focusCheckoutStep,
  OPENRECEIVE_COPY_FEEDBACK_MS,
  type TransientFeedbackController,
} from "@openreceive/browser/headless";
import * as React from "react";

export function useTransientValue<T>(
  resetValue: T,
  delayMs = OPENRECEIVE_COPY_FEEDBACK_MS,
): readonly [T, (value: T) => void] {
  const [value, setValue] = React.useState<T>(resetValue);
  const controller = React.useRef<TransientFeedbackController<T> | null>(null);

  React.useEffect(() => {
    controller.current?.clear();
    controller.current = createTransientFeedbackController({
      resetValue,
      delayMs,
      onValue: setValue,
    });
    return () => controller.current?.clear();
  }, [resetValue, delayMs]);

  const showValue = React.useCallback((nextValue: T) => {
    if (controller.current === null) {
      setValue(nextValue);
      return;
    }
    controller.current.show(nextValue);
  }, []);

  return [value, showValue];
}

export function useTickingUnixSeconds(active: boolean): number | undefined {
  const [now, setNow] = React.useState<number | undefined>(undefined);
  React.useEffect(() => {
    if (!active) {
      setNow(undefined);
      return;
    }
    const controller = createTickingValueController({
      onValue: setNow,
    });
    controller.start();
    return () => controller.stop();
  }, [active]);
  return now;
}

/**
 * Hand keyboard focus to the new step's heading or primary action when the
 * checkout moves to another step, the way the custom element does (see
 * `focusCheckoutStep`). Focus moves only when the payer was working in the
 * checkout: it was inside, or the button that held it was just replaced and
 * the browser dropped it to the page. A render while the payer is elsewhere on
 * the page never takes it.
 */
export function useStepFocus(rootRef: React.RefObject<HTMLElement | null>): void {
  const stepRef = React.useRef<string | undefined>(undefined);
  const hadFocusRef = React.useRef(false);
  React.useEffect(() => {
    const root = rootRef.current;
    if (root === null) return;
    const onFocusIn = () => {
      hadFocusRef.current = true;
    };
    let pending: ReturnType<typeof globalThis.setTimeout> | undefined;
    const onFocusOut = (event: FocusEvent) => {
      const left = event.target;
      // Decided once the move has finished: a control that was removed while
      // it held focus is a drop, not the payer leaving.
      globalThis.clearTimeout(pending);
      pending = globalThis.setTimeout(() => {
        pending = undefined;
        if (left instanceof Node && !left.isConnected) return;
        hadFocusRef.current = root.contains(root.ownerDocument.activeElement);
      }, 0);
    };
    root.addEventListener("focusin", onFocusIn);
    root.addEventListener("focusout", onFocusOut);
    return () => {
      globalThis.clearTimeout(pending);
      root.removeEventListener("focusin", onFocusIn);
      root.removeEventListener("focusout", onFocusOut);
    };
  }, [rootRef]);
  React.useEffect(() => {
    const root = rootRef.current;
    if (root === null) return;
    const active = root.ownerDocument.activeElement;
    const inside = active !== null && root.contains(active);
    const dropped =
      !inside && hadFocusRef.current && (active === null || active === root.ownerDocument.body);
    // An open dialog keeps its own focus.
    if (root.querySelector('[role="dialog"]') !== null) return;
    stepRef.current = focusCheckoutStep(
      root,
      dropped ? undefined : stepRef.current,
      inside || dropped,
    );
  });
}
