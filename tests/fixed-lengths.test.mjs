import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fixedLengths, remLengthsLeft, remToPixels } from "../tools/package/fixed-lengths.mjs";

// The checkout is sized in pixels. `rem` is the page's root font size, which a
// component cannot change: on a theme whose root is 62.5% (Magento's Luma) a
// stylesheet in `rem` drew the whole checkout at 62.5%.

test("a rem length becomes the pixels it stands for at the browser's 16px default", () => {
  for (const [from, to] of [
    ["1rem", "16px"],
    ["1.5rem", "24px"],
    [".25rem", "4px"],
    ["-.5rem", "-8px"],
    ["-0.125rem", "-2px"],
    ["0rem", "0px"],
    ["calc(.25rem * 4)", "calc(4px * 4)"],
    ["calc(var(--spacing) * -1 - .5rem)", "calc(var(--spacing) * -1 - 8px)"],
    ["0 .0625rem .1875rem #0003", "0 1px 3px #0003"],
    ["min(100%, 22.5rem)", "min(100%, 360px)"],
    ["(min-width:40rem)", "(min-width:640px)"],
    ["clamp(1rem,2.5vw,1.25rem)", "clamp(16px,2.5vw,20px)"],
  ]) {
    assert.equal(remToPixels(from), to, from);
  }
});

test("a name or a number that only contains the letters is left alone", () => {
  for (const same of [
    "var(--spacing-2rem)",
    "var(--size-1rem-x)",
    "#3rem",
    "1em",
    "2remx",
    "url(theme-1rem.png)",
    "premium",
    "12px",
  ]) {
    assert.equal(remToPixels(same), same, same);
  }
});

test("values and conditions change, and selectors do not", () => {
  const css = [
    ".w-\\[9rem\\]{width:9rem}",
    ".grid-cols-\\[9rem_1fr\\]{grid-template-columns:9rem 1fr}",
    "@container (min-width:40rem){.p-2{padding:.5rem}}",
    "@media (width>=48rem){.gap{gap:calc(.25rem*3)}}",
    ":host{--radius-field:.5rem;font-size:1rem;line-height:1.5}",
  ].join("");
  const fixed = fixedLengths(css);
  assert.equal(
    fixed,
    [
      ".w-\\[9rem\\]{width:144px}",
      ".grid-cols-\\[9rem_1fr\\]{grid-template-columns:144px 1fr}",
      "@container (min-width:640px){.p-2{padding:8px}}",
      "@media (width>=768px){.gap{gap:calc(4px*3)}}",
      ":host{--radius-field:8px;font-size:16px;line-height:1.5}",
    ].join(""),
  );
  assert.deepEqual(remLengthsLeft(fixed), []);
  assert.deepEqual(remLengthsLeft(css).slice(0, 2), ["width: 9rem", "grid-template-columns: 9rem"]);
});

// The stylesheets that ship: the one in the shadow root, and the scoped copies
// the React and web-component packages carry. A Tailwind or daisyUI update that
// writes a length the build does not turn fails here, not on a merchant's theme.
for (const file of [
  "packages/js/browser/src/styles.css",
  "packages/js/elements/src/styles.css",
  "packages/js/react/src/styles.css",
]) {
  test(`${file} holds no rem length`, () => {
    const css = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.ok(css.length > 50_000, "the built stylesheet, not a stub");
    assert.deepEqual(remLengthsLeft(css), []);
  });
}

test("the stylesheet compiled into the browser bundle holds no rem length", () => {
  const source = readFileSync(
    new URL("../packages/js/browser/src/generated/compiled-styles.ts", import.meta.url),
    "utf8",
  );
  // The module's string literal is the stylesheet: a value's `rem` would read `<digit>rem;` or `<digit>rem}`.
  assert.equal(
    /(?<![\w.#-])-?(?:\d+\.?\d*|\.\d+)rem[;})\s,]/.test(source.replace(/\\\[[^\]]*\\\]/g, "")),
    false,
  );
});
