import { type BrowserLogContext, copyTextToClipboard } from "@openreceive/browser/headless";
import type * as React from "react";

export function joinClassNames(...values: readonly (string | undefined)[]): string | undefined {
  const joined = values.filter(Boolean).join(" ");
  return joined === "" ? undefined : joined;
}

/** Readonly value fields: click/focus selects all; block partial selection. */
export function selectAllInputHandlers(): {
  readonly onFocus: (event: React.FocusEvent<HTMLInputElement>) => void;
  readonly onClick: (event: React.MouseEvent<HTMLInputElement>) => void;
  readonly onMouseUp: (event: React.MouseEvent<HTMLInputElement>) => void;
  readonly onSelect: (event: React.SyntheticEvent<HTMLInputElement>) => void;
} {
  const selectAll = (input: HTMLInputElement) => {
    input.select();
  };
  return {
    onFocus: (event) => {
      selectAll(event.currentTarget);
    },
    onClick: (event) => {
      selectAll(event.currentTarget);
    },
    onMouseUp: (event) => {
      // Keep the focus-driven full selection; otherwise the click collapses it.
      event.preventDefault();
    },
    onSelect: (event) => {
      const input = event.currentTarget;
      if (input.selectionStart !== 0 || input.selectionEnd !== input.value.length) {
        input.setSelectionRange(0, input.value.length);
      }
    },
  };
}

/**
 * The clipboard API, then the selection-based copy where that API is missing
 * or refuses: the same path the element's copy buttons take.
 */
export async function copyText(
  text: string,
  clipboard?: Pick<Clipboard, "writeText">,
): Promise<void> {
  await copyTextToClipboard(text, clipboard);
}

export function getCheckoutLogContext(data: {
  readonly invoice_id?: string;
  readonly payment_hash?: string;
  readonly amount_msats?: number;
  readonly transaction_state?: string;
  readonly workflow_state?: string;
}): BrowserLogContext {
  return {
    ...(data.invoice_id === undefined ? {} : { invoice_id: data.invoice_id }),
    ...(data.payment_hash === undefined ? {} : { payment_hash: data.payment_hash }),
    ...(data.amount_msats === undefined ? {} : { amount_msats: data.amount_msats }),
    ...(data.transaction_state === undefined ? {} : { transaction_state: data.transaction_state }),
    ...(data.workflow_state === undefined ? {} : { workflow_state: data.workflow_state }),
  };
}
