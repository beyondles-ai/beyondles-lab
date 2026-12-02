import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ db: { apiKey: { findUnique: vi.fn(async () => null), update: vi.fn() } } }));

import { requireApiKey } from "@/lib/api-auth";
import { ApiError } from "@/lib/api-errors";
import { API_KEY_PREFIX } from "@/lib/lab";
import { checkLabPlatformKey } from "@/lib/lab-platform-door";
import { LAB_PLATFORM_ROUTES } from "@/lib/lab-platform-routes";
import { isPublicPath } from "@/lib/public-paths-rules";

const KEY = "p".repeat(40);
const ROUTES = [
  { id: "events", keyVariable: "LAB_PLATFORM_EVENTS_KEY", reason: "event feed" },
  { id: "summary", keyVariable: "LAB_PLATFORM_SUMMARY_KEY", reason: "figures" },
];

function req(key?: string, path = "/api/lab-platform/events"): Request {
  return new Request(`http://lab.test${path}`, { headers: key ? { "x-api-key": key } : {} });
}

describe("Lab platform routes (check 35i)", () => {
  it("every listed route has an id, its own LAB_PLATFORM_<NAME>_KEY and a reason (a Lab may list its own)", () => {
    const ids = new Set<string>();
    for (const r of LAB_PLATFORM_ROUTES) {
      expect(r.id).toMatch(/^[a-z][a-z0-9-]*$/);
      expect(r.keyVariable).toMatch(/^LAB_PLATFORM_[A-Z0-9_]+_KEY$/);
      expect(r.reason.trim().length).toBeGreaterThan(0);
      expect(ids.has(r.id)).toBe(false);
      ids.add(r.id);
    }
  });

  it("opens a listed route with its own key", () => {
    const result = checkLabPlatformKey(req(KEY), "events", ROUTES, { LAB_PLATFORM_EVENTS_KEY: KEY });
    expect(result).toMatchObject({ ok: true, route: { id: "events" } });
  });

  it("refuses a missing or wrong key with 401", () => {
    expect(checkLabPlatformKey(req(), "events", ROUTES, { LAB_PLATFORM_EVENTS_KEY: KEY })).toMatchObject({ status: 401 });
    expect(checkLabPlatformKey(req(`${KEY}x`), "events", ROUTES, { LAB_PLATFORM_EVENTS_KEY: KEY })).toMatchObject({
      status: 401,
    });
  });

  it("a key of one route never opens another route", () => {
    const env = { LAB_PLATFORM_EVENTS_KEY: KEY, LAB_PLATFORM_SUMMARY_KEY: "s".repeat(40) };
    expect(checkLabPlatformKey(req(KEY), "summary", ROUTES, env)).toMatchObject({ status: 401 });
  });

  it("stays closed (503) when unset, short, shaped like a customer key, reused or unlisted", () => {
    expect(checkLabPlatformKey(req(KEY), "events", ROUTES, {})).toMatchObject({ status: 503 });
    expect(checkLabPlatformKey(req("short"), "events", ROUTES, { LAB_PLATFORM_EVENTS_KEY: "short" })).toMatchObject({
      status: 503,
    });
    const labShaped = `${API_KEY_PREFIX}${"a".repeat(40)}`;
    expect(checkLabPlatformKey(req(labShaped), "events", ROUTES, { LAB_PLATFORM_EVENTS_KEY: labShaped })).toMatchObject({
      status: 503,
    });
    expect(
      checkLabPlatformKey(req(KEY), "events", ROUTES, { LAB_PLATFORM_EVENTS_KEY: KEY, PLATFORM_EXPORT_KEY: KEY }),
    ).toMatchObject({ status: 503 });
    expect(
      checkLabPlatformKey(req(KEY), "events", ROUTES, { LAB_PLATFORM_EVENTS_KEY: KEY, LAB_PLATFORM_SUMMARY_KEY: KEY }),
    ).toMatchObject({ status: 503 });
    expect(checkLabPlatformKey(req(KEY), "other", ROUTES, { LAB_PLATFORM_EVENTS_KEY: KEY })).toMatchObject({ status: 503 });
    expect(
      checkLabPlatformKey(req(KEY), "bad", [{ id: "bad", keyVariable: "SOME_KEY", reason: "x" }], { SOME_KEY: KEY }),
    ).toMatchObject({ status: 503 });
  });

  it("a platform key reaches no customer function: the machine door answers 401", async () => {
    vi.stubEnv("LAB_PLATFORM_EVENTS_KEY", KEY);
    try {
      await requireApiKey(new Request("http://lab.test/api/v1/notes", { headers: { "x-api-key": KEY } }));
      throw new Error("accepted");
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).status).toBe(401);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("the middleware lets /api/lab-platform/* through to the route's own key check, and nothing beside it", () => {
    expect(isPublicPath("/api/lab-platform/events", [])).toBe(true);
    expect(isPublicPath("/api/lab-platformx", [])).toBe(false);
  });
});
