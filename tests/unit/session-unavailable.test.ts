import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => new Headers(),
}));

import {
  SessionUnavailableError,
  __clearIntrospectionCacheForTests,
  introspect,
  introspectState,
} from "@/lib/auth";

/**
 * Dev #496: "the Suite could not be asked" is not "signed out". A Suite 5xx,
 * a rate limit or a network error must never send the person to the login
 * (the Suite login is down too, so that is a loop) and never answer 401.
 */

const ORG = "11111111-1111-4111-8111-111111111111";

function token(payload: Record<string, unknown>): string {
  return jwt.sign(payload, "test-secret", { issuer: "company-brain", audience: "brain-app" });
}

function fakeFetch(status: number, body: unknown = {}): typeof fetch {
  return (async () =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })) as typeof fetch;
}

const failing = (async () => {
  throw new Error("ECONNREFUSED");
}) as unknown as typeof fetch;

describe("introspectState", () => {
  beforeEach(() => {
    __clearIntrospectionCacheForTests();
    vi.stubEnv("NEXT_PUBLIC_PLATFORM_URL", "https://suite.example");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("says ok with the session when the Suite confirms the same user", async () => {
    const t = token({ type: "access", userId: "u1", organisationId: ORG });
    const state = await introspectState(t, fakeFetch(200, { user: { id: "u1" } }));
    expect(state.state).toBe("ok");
    expect(state.state === "ok" && state.session.userId).toBe("u1");
  });

  it("says signed-out on 401, 403 and on a foreign user", async () => {
    const t = token({ type: "access", userId: "u1", organisationId: ORG });
    expect((await introspectState(t, fakeFetch(401))).state).toBe("signed-out");
    __clearIntrospectionCacheForTests();
    expect((await introspectState(t, fakeFetch(403))).state).toBe("signed-out");
    __clearIntrospectionCacheForTests();
    expect((await introspectState(t, fakeFetch(200, { user: { id: "other" } }))).state).toBe("signed-out");
  });

  it("says unavailable on a 5xx, a 429 and a network error, and caches none of them", async () => {
    const t = token({ type: "access", userId: "u1", organisationId: ORG });
    expect((await introspectState(t, fakeFetch(502))).state).toBe("unavailable");
    expect((await introspectState(t, fakeFetch(429))).state).toBe("unavailable");
    expect((await introspectState(t, failing)).state).toBe("unavailable");
    // Not cached: the next request with a healthy Suite succeeds.
    expect((await introspectState(t, fakeFetch(200, { user: { id: "u1" } }))).state).toBe("ok");
  });

  it("says unavailable when no Suite is configured", async () => {
    vi.stubEnv("NEXT_PUBLIC_PLATFORM_URL", "");
    const t = token({ type: "access", userId: "u1", organisationId: ORG });
    expect((await introspectState(t, fakeFetch(200, { user: { id: "u1" } }))).state).toBe("unavailable");
  });

  it("keeps introspect() as before: null for everything that is not ok", async () => {
    const t = token({ type: "access", userId: "u1", organisationId: ORG });
    expect(await introspect(t, fakeFetch(503))).toBeNull();
  });
});

describe("callers of an unavailable Suite", () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("@/lib/auth");
  });

  async function withUnavailableSuite() {
    vi.resetModules();
    const real = await vi.importActual<typeof import("@/lib/auth")>("@/lib/auth");
    vi.doMock("@/lib/auth", () => ({
      ...real,
      getAuthToken: async () => "some-token",
      getSessionState: async () => ({ state: "unavailable" as const }),
      getSession: async () => null,
      verifySuiteTokenState: async () => ({ state: "unavailable" as const }),
      verifySuiteToken: async () => null,
    }));
  }

  it("requireSession throws SessionUnavailableError instead of redirecting to the login", async () => {
    await withUnavailableSuite();
    const redirect = vi.fn();
    vi.doMock("next/navigation", () => ({ redirect }));
    const { requireSession } = await import("@/lib/rbac");
    const auth = await import("@/lib/auth");
    await expect(requireSession()).rejects.toBeInstanceOf(auth.SessionUnavailableError);
    expect(redirect).not.toHaveBeenCalled();
    vi.doUnmock("next/navigation");
  });

  it("the notification bell answers 503 'try again', not 401", async () => {
    await withUnavailableSuite();
    const route = await import("@/app/api/platform-notifications/[...path]/route");
    const res = await route.GET(new Request("https://lab.example/api/platform-notifications/list"), {
      params: Promise.resolve({ path: ["list"] }),
    });
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("UNAVAILABLE");
  });

  it("a Suite token at an API door answers 'unavailable', not 'invalid'", async () => {
    await withUnavailableSuite();
    const { suiteSessionVerifier } = await import("@/lib/bearer-door");
    const verifier = suiteSessionVerifier({ name: "suite", doors: ["v1"], scopes: ["notes:read"] as never });
    const outcome = await verifier.verify(token({ type: "access", userId: "u1", organisationId: ORG }));
    expect(outcome).toMatchObject({ ok: false, reason: "unavailable" });
  });
});

describe("SessionUnavailableError", () => {
  it("is a named error the error pages can recognise", () => {
    const e = new SessionUnavailableError();
    expect(e.name).toBe("SessionUnavailableError");
    expect(e).toBeInstanceOf(Error);
  });
});
