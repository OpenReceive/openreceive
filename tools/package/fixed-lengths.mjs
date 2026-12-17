// The checkout is sized in pixels, not in `rem`.
//
// Tailwind and daisyUI write every length in `rem`, and `rem` is the font size
// of the PAGE's root element. Nothing a component does can change it: not the
// shadow root, not a `font-size` on the host. Magento's Luma theme sets
// `html { font-size: 62.5% }` (so 1rem is 10px there), and the whole checkout
// came out at 62.5%: text, paddings, the QR code and the buttons. A theme that
// sets a larger root made it too big by the same rule. The container
// breakpoints moved with it too, because a container query reads `rem` from
// the root as well: `@container (min-width: 40rem)` was 400px on Luma.
//
// So the build turns each `rem` into the pixels it stands for at the browser's
// 16px default, in declaration values and in `@container` / `@media`
// conditions. Selectors are left alone: `.grid-cols-\[9rem_…\]` is a class
// name the markup carries. The browser's page zoom still scales the checkout;
// it scales pixels.
import postcss from "postcss";

export const PIXELS_PER_REM = 16;

// A number directly followed by `rem`, with its sign, that is not part of a
// longer number or name: `--spacing-2rem` and `#3rem` are left alone.
const REM_LENGTH = /(?<![\w.#])(?<!\w-)(-?(?:\d+\.?\d*|\.\d+))rem(?![\w-])/g;

/** `1.5rem` → `24px`, `-.25rem` → `-4px`, `calc(.25rem * 4)` → `calc(4px * 4)`. */
export function remToPixels(value) {
  return value.replace(
    REM_LENGTH,
    (_match, number) => `${Number((Number(number) * PIXELS_PER_REM).toFixed(4))}px`,
  );
}

/** The stylesheet with every `rem` length in a value or a condition as pixels. */
export function fixedLengths(css) {
  const sheet = postcss.parse(css);
  sheet.walkDecls((declaration) => {
    if (declaration.value.includes("rem")) declaration.value = remToPixels(declaration.value);
  });
  sheet.walkAtRules((rule) => {
    if (rule.params.includes("rem")) rule.params = remToPixels(rule.params);
  });
  return sheet.toString();
}

/** Every `rem` length left in a value or a condition, for the build's own check. */
export function remLengthsLeft(css) {
  const left = [];
  const sheet = postcss.parse(css);
  const note = (text, where) => {
    for (const match of text.matchAll(REM_LENGTH)) left.push(`${where}: ${match[0].trim()}`);
  };
  sheet.walkDecls((declaration) => note(declaration.value, declaration.prop));
  sheet.walkAtRules((rule) => note(rule.params, `@${rule.name}`));
  return left;
}
