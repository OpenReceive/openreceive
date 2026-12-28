// The checkout's own buttons and fields, kept clear of a host page's reset.
//
// Every rule of the shipped sheet sits in a cascade layer, and a plain rule of
// the page beats a layered one whatever its specificity. That is how a host
// restyles the checkout on purpose. It is also how a reset undoes it by
// accident: Tailwind 3's preflight, most hand-written resets and many WordPress
// themes start with a plain `button { padding: 0; … }`, and "Copy invoice" and
// "How To Pay" came out as bare text (a Base44 shop, 2026-12-27).
//
// These rules stand outside every layer and say one thing, `revert-layer`: take
// what the layers say. On a page without such a reset that changes nothing.
//
// The selector weighs more than any rule that names elements only (`button`,
// `* button`, `form button`) and less than any rule with a class, an attribute
// or an id, so whatever a host wrote for these buttons still wins:
//
//   :where([data-openreceive-root])   no weight of its own
//   button:where(.btn, …)             only what we draw: a host's own button in
//                                     `<Checkout>`'s children keeps its rules
//   :not(<eight element names>)       weighs eight elements, and always matches
//
// A filled button leaves its fill and its text colour to the host together.
// Tailwind 3 before 3.4.2 takes the fill with `[type='button']`, which outweighs
// this file: our light text without our fill would be white on white.
import { STYLE_ROOT_ATTRIBUTE } from "./scope-styles.mjs";

const SCOPE = `:where([${STYLE_ROOT_ATTRIBUTE}])`;
const WEIGHT = `:not(${Array(8).fill("or-none").join(" ")})`;

/** Every button and field the checkout draws: buttons, text links, payment tiles, route cards, text fields. */
export const CHECKOUT_CONTROLS = "button:where(.btn,.link,.rounded-box,.card),input:where(.input)";

/** All that a reset sets on a button, except its fill and its text colour. */
const FILLED_BUTTON_PROPERTIES = [
  "font",
  "letter-spacing",
  "text-transform",
  "text-decoration",
  "margin",
  "padding",
  "border",
  "border-radius",
  "box-shadow",
  "display",
  "width",
  "height",
  "min-width",
  "min-height",
  "cursor",
];

export const hostResetStyles = [
  `${SCOPE} :is(${CHECKOUT_CONTROLS}):where(:not(.btn-primary))${WEIGHT}{all:revert-layer}`,
  `${SCOPE} button:where(.btn-primary)${WEIGHT}{${FILLED_BUTTON_PROPERTIES.map((name) => `${name}:revert-layer`).join(";")}}`,
].join("\n");
