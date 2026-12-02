import type { CSSProperties } from "react";

/**
 * A colour the CUSTOMER stored (a stage, a label, a brand colour): customer
 * data, not a UI colour (docs/FRAME.md 10.1, block 13). It is rendered from
 * the data as an inline style, only through this helper or the
 * `CustomerColour` component (src/components/frame/CustomerColour.tsx). The
 * value must be a plain hex colour (`#rgb` or `#rrggbb`); anything else
 * (a CSS expression, `url(...)`, a Tailwind class) gives no style, so the
 * element falls back to the Beyondles colours of its classes.
 *
 * A Lab that stored colours in another shape (for example Tailwind class
 * names) converts the stored rows to hex in a migration; the mapping lives in
 * that migration, never in code.
 */

const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/** The CSS properties a customer colour may set. */
export const CUSTOMER_COLOUR_PROPERTIES = ["backgroundColor", "color", "borderColor", "fill", "stroke"] as const;
export type CustomerColourProperty = (typeof CUSTOMER_COLOUR_PROPERTIES)[number];

/** The stored value as a lower-case hex colour, or null when it is not one. */
export function customerColour(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  return HEX.test(v) ? v.toLowerCase() : null;
}

/** The inline style for a stored colour, or undefined (no style) when the value is not a hex colour. */
export function customerColourStyle(
  value: unknown,
  property: CustomerColourProperty = "backgroundColor",
): CSSProperties | undefined {
  const colour = customerColour(value);
  if (!colour || !(CUSTOMER_COLOUR_PROPERTIES as readonly string[]).includes(property)) return undefined;
  return { [property]: colour } as CSSProperties;
}
