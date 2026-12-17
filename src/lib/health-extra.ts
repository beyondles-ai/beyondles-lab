/**
 * Lab-owned health fields (docs/FRAME.md 7c, check 35d). The public health
 * answer spreads these first, so a frame field always wins. Return scalars
 * (state words such as "ok" / "unconfigured", booleans), or one level deep a
 * plain object or an array of such scalars; deeper values are dropped. Never a
 * setting's value, an address or a customer count. Synchronous, without a
 * database query, a network call or a door import.
 */
export type HealthScalar = string | number | boolean | null;
export type HealthValue = HealthScalar | HealthScalar[] | Record<string, HealthScalar>;

export function labHealthFields(): Record<string, HealthValue> {
  return {};
}
