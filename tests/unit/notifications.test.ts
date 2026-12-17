import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The notification bell of the frame (Dev #474, docs/FRAME.md 9.7): the shell
 * turns it on, the same-origin route passes the person's session to the
 * platform's notification door, the middleware lets the route answer 401 itself.
 * The Lab's own types are tested in notification-types.test.ts.
 */

const root = path.resolve(__dirname, "..", "..");
const source = (rel: string): string =>
  readFileSync(path.join(root, rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");

describe("the wiring of the bell", () => {
  it("the layout turns on the shell's bell and adds none of its own", () => {
    const layout = source("src/app/(app)/layout.tsx");
    expect(layout).toMatch(/<AppShell\b[\s\S]*\bnotifications=\{\{\}\}/);
    expect(layout).not.toMatch(/headerActions/);
  });

  it("mounts the bell routes without the settings routes (the Suite has the settings page)", () => {
    const route = source("src/app/api/platform-notifications/[...path]/route.ts");
    expect(route).toMatch(/createNotificationRoutes\(/);
    expect(route).not.toMatch(/settings\s*:\s*true/);
    expect(route).toMatch(/getAuthToken/);
    expect(route).toMatch(/getSessionState/);
  });

  it("writes the four handlers out as `export async function` (readers of routes do not see `export const`)", () => {
    const route = source("src/app/api/platform-notifications/[...path]/route.ts");
    for (const method of ["GET", "POST", "PUT", "DELETE"]) {
      expect(route, `${method} handler`).toMatch(new RegExp(`export async function ${method}\\(`));
    }
    expect(route).not.toMatch(/export const (GET|POST|PUT|DELETE)\b/);
  });

  it("is listed in the functions manifest as a frame service", () => {
    expect(source("src/server/functions.manifest.ts")).toMatch(/"platform-notifications":/);
    expect(readFileSync(path.join(root, "docs", "EXCLUSIONS.md"), "utf8")).toContain("`platform-notifications`");
  });
});

describe("the bell route", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("PLATFORM_API_URL", "https://api-staging.test");
    vi.stubEnv("PLATFORM_API_KEY", "test-key-not-real");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.doUnmock("@/lib/auth");
  });

  const context = { params: Promise.resolve({ path: ["unread-count"] }) };
  const VALID_SESSION = {
    userId: "user-1",
    email: "person@example.com",
    name: "Person",
    role: "member",
    organisationId: "00000000-0000-4000-8000-000000000001",
    organisationSlug: "example",
  };

  it("answers 401 for a forged or expired cookie and never calls the door", async () => {
    // A cookie is present, but the Lab's own session check rejects it.
    vi.doMock("@/lib/auth", () => ({ getAuthToken: async () => "forged-token", getSessionState: async () => ({ state: "signed-out" as const }) }));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { GET, POST } = await import("@/app/api/platform-notifications/[...path]/route");
    const response = await GET(new Request("https://lab.test/api/platform-notifications/unread-count"), context);
    expect(response.status).toBe(401);
    const write = await POST(
      new Request("https://lab.test/api/platform-notifications/read-all", { method: "POST", headers: { Origin: "https://lab.test" } }),
      { params: Promise.resolve({ path: ["read-all"] }) },
    );
    expect(write.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("answers 401 without a session and never calls the door", async () => {
    vi.doMock("@/lib/auth", () => ({ getAuthToken: async () => undefined, getSessionState: async () => ({ state: "signed-out" as const }) }));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { GET } = await import("@/app/api/platform-notifications/[...path]/route");
    const response = await GET(new Request("https://lab.test/api/platform-notifications/unread-count"), context);
    expect(response.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("passes the person's session token and the Lab's key to the door", async () => {
    vi.doMock("@/lib/auth", () => ({ getAuthToken: async () => "person-token", getSessionState: async () => ({ state: "ok" as const, session: VALID_SESSION }) }));
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ success: true, data: { count: 3 } }), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { GET } = await import("@/app/api/platform-notifications/[...path]/route");
    const response = await GET(new Request("https://lab.test/api/platform-notifications/unread-count"), context);
    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, { headers: Record<string, string> }];
    expect(url).toBe("https://api-staging.test/api/v1/notify/me/inbox/unread-count");
    expect(init.headers.Authorization).toBe("Bearer person-token");
    expect(init.headers["X-API-Key"]).toBe("test-key-not-real");
  });

  it("does not mount the settings routes", async () => {
    vi.doMock("@/lib/auth", () => ({ getAuthToken: async () => "person-token", getSessionState: async () => ({ state: "ok" as const, session: VALID_SESSION }) }));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { GET } = await import("@/app/api/platform-notifications/[...path]/route");
    const response = await GET(
      new Request("https://lab.test/api/platform-notifications/preferences"),
      { params: Promise.resolve({ path: ["preferences"] }) },
    );
    expect(response.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
