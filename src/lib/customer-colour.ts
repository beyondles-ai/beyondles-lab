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
 * A Lab that stored colours as NAMES of an older palette (a word, or the
 * Tailwind class string it was picked with) lists them once in
 * `LEGACY_COLOUR_NAMES` (src/lib/customer-colour-names.ts, check 35s): name to
 * hex, read only here. Converting the rows in a migration is the other way.
 */

import { LEGACY_COLOUR_NAMES } from "@/lib/customer-colour-names";

const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/** The CSS properties a customer colour may set. */
export const CUSTOMER_COLOUR_PROPERTIES = ["backgroundColor", "color", "borderColor", "fill", "stroke"] as const;
export type CustomerColourProperty = (typeof CUSTOMER_COLOUR_PROPERTIES)[number];

/**
 * The stored value as a lower-case hex colour: a hex value as it is, a legacy
 * name through `names`; null for anything else (also a table value that is
 * not hex).
 */
export function resolveCustomerColour(value: unknown, names: Readonly<Record<string, string>>): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  if (HEX.test(v)) return v.toLowerCase();
  const key = v.toLowerCase();
  const mapped = Object.prototype.hasOwnProperty.call(names, key) ? names[key] : undefined;
  return typeof mapped === "string" && HEX.test(mapped) ? mapped.toLowerCase() : null;
}

/** The stored value as a lower-case hex colour, or null when it is neither hex nor a listed legacy name. */
export function customerColour(value: unknown): string | null {
  return resolveCustomerColour(value, LEGACY_COLOUR_NAMES);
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
