import { createHash, timingSafeEqual } from "node:crypto";

import { API_KEY_PREFIX } from "@/lib/lab";
import { LAB_PLATFORM_ROUTES, type LabPlatformRoute } from "@/lib/lab-platform-routes";

/**
 * The door of a Lab platform route (docs/FRAME.md 7c, check 35i).
 *
 * Some callers are other Beyondles products acting for MANY organisations at
 * once (an event feed, a relay). Such a caller never gets a key at the
 * machine door: the machine door is per organisation, and a key there must
 * never read across organisations. Instead the Lab lists the route in
 * `src/lib/lab-platform-routes.ts` (id, key variable, reason), the route lives
 * at `src/app/api/lab-platform/<id>/route.ts` and its first statement is
 * `checkLabPlatformKey(request, "<id>")`, like the frame's `/api/platform/*`
 * routes:
 *
 *  - `X-API-Key` against the route's own setting, constant time;
 *  - unset, shorter than 32 characters, shaped like a Lab key or a Beyondles
 *    key, or equal to another key setting of this Lab = `503`, never open;
 *  - one key per route: a key opens exactly one route and no customer
 *    function (it is no Lab key, so the machine door answers 401).
 */

export type LabPlatformAuthResult =
  | { ok: true; route: LabPlatformRoute }
  | { ok: false; status: 401 | 503; code: "UNAUTHORIZED" | "NOT_CONFIGURED"; message: string };

/** Key settings of the frame; a Lab platform key never repeats one of them. */
const FRAME_KEY_SETTINGS = [
  "PLATFORM_EXPORT_KEY",
  "PLATFORM_DELETE_KEY",
  "PLATFORM_REASSIGN_KEY",
  "PLATFORM_API_KEY",
];

export const KEY_VARIABLE = /^LAB_PLATFORM_[A-Z0-9_]+_KEY$/;
const MIN_LENGTH = 32;

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function notConfigured(message: string): LabPlatformAuthResult {
  return { ok: false, status: 503, code: "NOT_CONFIGURED", message };
}

export function checkLabPlatformKey(
  request: Request,
  id: string,
  routes: readonly LabPlatformRoute[] = LAB_PLATFORM_ROUTES,
  env: Record<string, string | undefined> = process.env,
): LabPlatformAuthResult {
  const route = routes.find((r) => r.id === id);
  if (!route || !KEY_VARIABLE.test(route.keyVariable)) return notConfigured("This platform route is not registered.");
  const expected = env[route.keyVariable]?.trim() ?? "";
  if (expected.length < MIN_LENGTH) return notConfigured(`${route.keyVariable} is not set (or too short) on this server.`);
  if (expected.startsWith(API_KEY_PREFIX) || expected.startsWith("bk_")) {
    return notConfigured(`${route.keyVariable} has the shape of a customer key; use a separate random value.`);
  }
  const others = [
    ...FRAME_KEY_SETTINGS,
    ...routes.filter((r) => r.id !== id).map((r) => r.keyVariable),
  ];
  if (others.some((name) => (env[name]?.trim() ?? "") === expected)) {
    return notConfigured(`${route.keyVariable} repeats another key of this Lab; one key per purpose.`);
  }
  const presented = request.headers.get("x-api-key")?.trim() ?? "";
  if (presented.length === 0 || !timingSafeEqual(digest(expected), digest(presented))) {
    return { ok: false, status: 401, code: "UNAUTHORIZED", message: "Header X-API-Key is missing or invalid." };
  }
  return { ok: true, route };
}
