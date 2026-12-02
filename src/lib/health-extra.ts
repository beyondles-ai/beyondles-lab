/**
 * Lab-owned health fields (docs/FRAME.md 7c, check 35d). The public health
 * answer spreads these first, so a frame field always wins. Return flat
 * scalars only (state words such as "ok" / "unconfigured", booleans), never a
 * setting's value, an address or a customer count. Synchronous, without a
 * database query, a network call or a door import.
 */
export type HealthValue = string | number | boolean | null;

export function labHealthFields(): Record<string, HealthValue> {
  return {};
}
