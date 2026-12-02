// Hand-written module shape for the shipped SFC (the raw component is copied into dist
// by the package build, so no compiler emits this). The props themselves come from the
// shared wrapper type, so the surface exists in exactly one place.
//
// Typed as Svelte 5's `Component`, not a `SvelteComponent` subclass: the peer
// is Svelte >= 5, where `new Checkout(...)` throws and `mount()` is the only
// way in — a class typing advertised an instantiation that fails.
import type { Component, Snippet } from "svelte";
import type { WrapperCheckoutComponentProps } from "./index.js";

export type SvelteCheckoutProps = WrapperCheckoutComponentProps & {
  /**
   * Order context above the payment UI, projected into the element's `order`
   * slot (where React's children render). `slot="order"` content in a legacy
   * component works the same way.
   */
  readonly order?: Snippet;
  /** Children that carry `slot="order"` themselves pass straight through. */
  readonly children?: Snippet;
};

declare const Checkout: Component<SvelteCheckoutProps>;
export default Checkout;
