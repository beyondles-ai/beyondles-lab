import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { JWKS_URL, PLATFORM, TEST_ISSUER, keyDocument, signToken, type TestClaims } from "../support/on-behalf";

vi.mock("server-only", () => ({}));

const h = vi.hoisted(() => {
  const touched = vi.fn();
  const table = () => ({
    findUnique: vi.fn(async () => (touched(), null)),
    findFirst: vi.fn(async () => (touched(), null)),
    findMany: vi.fn(async () => (touched(), [])),
    create: vi.fn(async () => (touched(), {})),
    update: vi.fn(async () => (touched(), {})),
    upsert: vi.fn(async () => (touched(), {})),
  });
  return {
    touched,
    dbMock: {
      apiKey: table(),
      note: table(),
      organisation: table(),
      accessMigration: { findUnique: vi.fn(async () => null) },
    },
  };
});
vi.mock("@/lib/db", () => ({ db: h.dbMock }));
vi.mock("@/lib/access/executor", () => ({
  withAccessTx: (work: (sql: { query: () => Promise<never[]> }) => unknown) =>
    work({ query: async () => [] }),
}));

import { GET as describeRoute } from "@/app/api/mcp/describe/route";
import { POST as mcpRoute } from "@/app/api/mcp/route";
import { GET as listNotesRoute } from "@/app/api/v1/notes/route";
import { requireApiKey } from "@/lib/api-auth";
import { ApiError } from "@/lib/api-errors";
import { __clearAccessCacheForTests } from "@/lib/platform/access";
import { __resetRateLimitForTests } from "@/lib/rate-limit";
import { __resetOboDoorForTests } from "@/lib/tool-door/obo-door";
import { __resetReleaseGateForTests } from "@/lib/tool-door/release-gate";

/**
 * The connection service may hold a classic token for nobody (`cp: connections`,
 * no person, no agent, no key). The platform issues it for one question at the
 * shared service routes; at a machine door it is no credential at all.
 */

const ORG = "11111111-1111-4111-8111-111111111111";
const USER = "33333333-3333-4333-8333-333333333333";
const AUD = "examplelab";

let calls: string[];

function fakeFetch() {
  return vi.fn(async (input: string | URL) => {
    const url = String(input);
    calls.push(url);
    if (url === JWKS_URL) return Response.json(keyDocument());
    if (url.startsWith(`${PLATFORM}/api/access/orgs/`)) {
      return Response.json({
        success: true,
        data: {
          userId: USER,
          organisationId: ORG,
          email: null,
          orgRole: null,
          revokedAt: null,
          memberActive: true,
          collections: [],
          settings: { membersMayShareOrg: true, membersMayCreateCollections: true },
          product: { key: AUD, productRole: "user", governed: true, accessMode: "assigned", personalAllowed: true },
          grantedLevels: {},
        },
      });
    }
    if (url.startsWith(`${PLATFORM}/api/registry/released`)) {
      return Response.json({
        success: true,
        data: { organisationId: ORG, product: AUD, kind: "lab", organisationStatus: "active", released: true },
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
}

const request = (token: string, path = "/api/v1/notes", method = "GET") =>
  new NextRequest(`http://lab.test${path}`, { method, headers: { authorization: `Bearer ${token}` } });

const token = (claims: Partial<TestClaims>) => signToken({ aud: AUD, org: ORG, ...claims });
const forNobody = () => token({ cp: "connections" });

/** Everything a caller can see of a refusal. */
async function answerOf(value: string, method = "GET") {
  const error = await requireApiKey(request(value, "/api/v1/notes", method)).then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ApiError);
  const { status, code, message, fields, headers, hint } = error as ApiError;
  return { status, code, message, fields, headers, hint };
}

beforeEach(() => {
  vi.clearAllMocks();
  calls = [];
  vi.stubEnv("PLATFORM_API_URL", PLATFORM);
  vi.stubEnv("PLATFORM_API_KEY", "examplelab-service-key");
  vi.stubEnv("ON_BEHALF_ISSUER", TEST_ISSUER);
  vi.stubEnv("JWT_SECRET", "");
  vi.stubEnv("ALLOW_LOCAL_JWT", "");
  vi.stubGlobal("fetch", fakeFetch());
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  __resetOboDoorForTests();
  __resetReleaseGateForTests();
  __clearAccessCacheForTests();
  __resetRateLimitForTests();
});

describe("the connection service's token for nobody", () => {
  it("is answered exactly like an invalid token, and nothing is read or written", async () => {
    const invalid = await answerOf(token({ cp: "connections", iat: 1_000_000 }));
    expect(invalid.status).toBe(401);

    expect(await answerOf(forNobody())).toEqual(invalid);
    expect(await answerOf(forNobody(), "POST")).toEqual(invalid);
    expect(h.touched).not.toHaveBeenCalled();
    expect(calls.filter((url) => url !== JWKS_URL)).toEqual([]);
  });

  it("opens neither the REST door nor the MCP door nor its describe route", async () => {
    for (const response of [
      await listNotesRoute(request(forNobody())),
      await mcpRoute(request(forNobody(), "/api/mcp", "POST")),
      await describeRoute(request(forNobody(), "/api/mcp/describe")),
    ]) {
      expect(response.status).toBe(401);
    }
    expect(h.touched).not.toHaveBeenCalled();
  });
});

describe("every other token stays as before", () => {
  it("a classic token of a core product with a person", async () => {
    const key = await requireApiKey(request(token({ cp: "horaizon", sub: USER })));
    expect(key).toMatchObject({ keyName: "horaizon", createdByUserId: USER, kind: "user" });
  });

  it("a classic token of the connection service that names a person", async () => {
    const key = await requireApiKey(request(token({ cp: "connections", sub: USER })));
    expect(key).toMatchObject({ keyName: "connections", createdByUserId: USER });
  });

  it("a key token", async () => {
    const keyId = "5d0c0000-0000-4000-8000-000000000001";
    const key = await requireApiKey(
      request(token({ cp: AUD, sub: USER, key: keyId, scp: [`${AUD}:read`] })),
    );
    expect(key).toMatchObject({ keyId: `bk:${keyId}`, beyondlesKeyId: keyId });
  });

  it("an agent token, also one of the connection service", async () => {
    for (const cp of ["horaizon", "connections"]) {
      const key = await requireApiKey(request(token({ cp, agt: { id: "a1", level: "organisation" } })));
      expect(key).toMatchObject({ keyName: cp, createdByUserId: null, kind: "worker" });
    }
  });

  it("a classic token without a person of another product", async () => {
    for (const cp of ["horaizon", "hrlab"]) {
      const key = await requireApiKey(request(token({ cp })));
      expect(key).toMatchObject({ keyName: cp, kind: "worker" });
    }
  });
});
