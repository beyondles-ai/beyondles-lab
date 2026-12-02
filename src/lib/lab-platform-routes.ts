/**
 * Lab-owned: routes for other Beyondles products that act for MANY
 * organisations at once (docs/FRAME.md 7c, check 35i). Empty by default.
 *
 * Each entry is a literal `{ id, keyVariable, reason }`:
 *  - `id`: lower case, digits, `-`; the route is
 *    `src/app/api/lab-platform/<id>/route.ts`;
 *  - `keyVariable`: `LAB_PLATFORM_<NAME>_KEY`, one per route, listed in
 *    `.env.example`;
 *  - `reason`: who calls it and why it cannot be a per-organisation function.
 *
 * Every exported handler of the route starts with
 * `checkLabPlatformKey(request, "<id>")` from `@/lib/lab-platform-door`.
 * A platform route never calls the machine door, never appears in the
 * manifest or the MCP catalogue, and its key opens nothing else. Where the
 * route writes per organisation, the organisation comes from the verified
 * body field and every query still names it in its `where`.
 *
 *   export const LAB_PLATFORM_ROUTES: readonly LabPlatformRoute[] = [
 *     { id: "events", keyVariable: "LAB_PLATFORM_EVENTS_KEY", reason: "event feed of a product for all organisations" },
 *   ];
 */
export interface LabPlatformRoute {
  id: string;
  keyVariable: string;
  reason: string;
}

export const LAB_PLATFORM_ROUTES: readonly LabPlatformRoute[] = [];
