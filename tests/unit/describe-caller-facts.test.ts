import { createHash } from "node:crypto";

import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  JWKS_URL,
  PLATFORM,
  TEST_ISSUER,
  keyDocument,
  signToken,
} from "../support/on-behalf";

/**
 * What a Lab's rule for the tool description may know about a key (Dev #453).
 * A Lab with a door of its own at `/api/v1` can refuse a Beyondles key that
 * nobody exchanged there. Its rule in src/lib/describe-extra.ts has to see that, or `/api/mcp/describe` promises a
 * tool that every call refuses. The door is the real one; the rules here are
 * those of such a Lab.
 */
vi.mock("server-only", () => ({}));
const h = vi.hoisted(() => ({
  apiKey: { findUnique: vi.fn(), update: vi.fn(async () => ({})) },
}));
vi.mock("@/lib/db", () => ({
  db: {
    apiKey: h.apiKey,
    organisation: { upsert: vi.fn(async () => ({})) },
    $transaction: async (work: (tx: unknown) => unknown) =>
      work({ $queryRawUnsafe: async () => [] }),
  },
}));
vi.mock("@/lib/describe-extra", () => ({
  TOOL_EXTRA_RIGHTS: {
    examplelab_get_note: (caller: DescribeCaller) =>
      !(caller.via === "api-key" && caller.beyondlesKeyId !== null),
  },
}));

import { GET as describeRoute } from "@/app/api/mcp/describe/route";
import { POST as mcpRoute } from "@/app/api/mcp/route";
import { GET as notesRoute } from "@/app/api/v1/notes/route";
import type { DescribeCaller } from "@/lib/api-auth";
import { hashApiKey } from "@/lib/api-keys";
import { __clearAccessCacheForTests } from "@/lib/platform/access";
import { __resetRateLimitForTests } from "@/lib/rate-limit";
import { __resetKeyExchangeForTests } from "@/lib/tool-door/key-exchange";
import { __resetOboDoorForTests } from "@/lib/tool-door/obo-door";
import { __resetReleaseGateForTests } from "@/lib/tool-door/release-gate";

const ORG = "11111111-1111-4111-8111-111111111111";
const USER = "33333333-3333-4333-8333-333333333333";
const KEY_ID = "5d0c0000-0000-4000-8000-000000000001";
const AUD = "examplelab";
const LAB_KEY = `examplelab_${"a".repeat(43)}`;
const BEYONDLES_KEY = `bk_72093b0f_${createHash("sha256").update("facts").digest("base64url")}`;

const claims = {
  aud: AUD,
  cp: AUD,
  org: ORG,
  sub: USER,
  role: "member",
  scp: [`${AUD}:read`],
  key: KEY_ID,
} as const;
const keyToken = () => signToken({ ...claims, scp: [...claims.scp] });

function storedKey(more: Record<string, unknown> = {}) {
  h.apiKey.findUnique.mockResolvedValue({
    id: "66666666-6666-4666-8666-666666666661",
    name: "k",
    organisationId: ORG,
    keyHash: hashApiKey(LAB_KEY),
    createdByUserId: null,
    kind: "WORKER",
    createdAt: new Date("2026-01-01"),
    revokedAt: null,
    frozenAt: null,
    lastUsedAt: new Date(),
    scopes: ["read"],
    ...more,
  });
}

/** Which of the two tools the description promises. */
async function promised(headers: Record<string, string>) {
  const response = await describeRoute(
    new NextRequest("http://lab.test/api/mcp/describe", { headers }),
  );
  expect(response.status).toBe(200);
  const text = await response.text();
  const { tools } = JSON.parse(text) as {
    tools: { name: string; available: boolean }[];
  };
  const of = (name: string) => tools.find((t) => t.name === name)?.available;
  return {
    list: of("examplelab_list_notes"),
    get: of("examplelab_get_note"),
    text,
  };
}
const labKey = () => promised({ "x-api-key": LAB_KEY });

beforeEach(() => {
  vi.clearAllMocks();
  for (const [name, value] of Object.entries({
    PLATFORM_API_URL: PLATFORM,
    PLATFORM_API_KEY: "examplelab-service-key",
    ON_BEHALF_ISSUER: TEST_ISSUER,
    NEXT_PUBLIC_PLATFORM_URL: "https://suite.test",
    JWT_SECRET: "",
    ALLOW_LOCAL_JWT: "",
  }))
    vi.stubEnv(name, value);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url === JWKS_URL) return Response.json(keyDocument());
      if (url === `${PLATFORM}/api/keys/exchange`) {
        const exp = Math.floor(Date.now() / 1000) + 300;
        return Response.json({
          success: true,
          data: {
            token: keyToken(),
            tokenType: "Bearer",
            expiresAt: new Date(exp * 1000).toISOString(),
            claims: { ...claims, exp },
          },
        });
      }
      if (url.startsWith(`${PLATFORM}/api/registry/released`))
        return Response.json({
          success: true,
          data: {
            organisationId: ORG,
            product: AUD,
            kind: "lab",
            organisationStatus: "active",
            released: true,
          },
        });
      if (url.includes("/api/access/orgs/"))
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
            settings: {
              membersMayShareOrg: true,
              membersMayCreateCollections: true,
            },
            product: {
              key: AUD,
              productRole: "user",
              governed: true,
              accessMode: "assigned",
              personalAllowed: true,
            },
            grantedLevels: {},
          },
        });
      throw new Error(`unexpected fetch ${url}`);
    }),
  );
  for (const level of ["log", "warn", "error"] as const)
    vi.spyOn(console, level).mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  __resetOboDoorForTests();
  __resetReleaseGateForTests();
  __clearAccessCacheForTests();
  __resetRateLimitForTests();
  __resetKeyExchangeForTests();
});

describe("a rule of the tool description sees what the Lab's own door refuses", () => {
  it("a key of another environment is an unknown key at both machine doors and in the description", async () => {
    vi.stubEnv("ON_BEHALF_ISSUER", "beyondles-platform:staging");
    const answers = async () => {
      const headers = { "x-api-key": LAB_KEY };
      const said = [];
      for (const response of [
        await describeRoute(
          new NextRequest("http://lab.test/api/mcp/describe", { headers }),
        ),
        await mcpRoute(
          new NextRequest("http://lab.test/api/mcp", {
            method: "POST",
            headers,
            body: "{}",
          }),
        ),
        await notesRoute(
          new NextRequest("http://lab.test/api/v1/notes", { headers }),
        ),
      ])
        said.push([response.status, await response.text()]);
      return said;
    };
    h.apiKey.findUnique.mockResolvedValue(null);
    const unknown = await answers();
    expect(unknown.map(([status]) => status)).toEqual([401, 401, 401]);
    // Also a frozen one: whoever asks at the wrong place learns nothing of the key.
    for (const more of [{}, { frozenAt: new Date() }, { kind: "USER" }]) {
      storedKey({ environment: "production", ...more });
      expect(await answers()).toEqual(unknown);
    }
    expect(h.apiKey.update).not.toHaveBeenCalled();
    storedKey({ environment: "staging" });
    expect(await labKey()).toMatchObject({ list: true, get: true });
  });

  it("without an environment on the key, or of the Lab, nothing is taken away", async () => {
    vi.stubEnv("ON_BEHALF_ISSUER", "beyondles-platform:staging");
    storedKey();
    expect(await labKey()).toMatchObject({ list: true });
    vi.stubEnv("ON_BEHALF_ISSUER", "");
    storedKey({ environment: "production" });
    expect(await labKey()).toMatchObject({ list: true });
  });

  it("a Beyondles key sent as it is is told apart from its token, which the client exchanged", async () => {
    expect(await promised({ "x-api-key": BEYONDLES_KEY })).toMatchObject({
      list: true,
      get: false,
    });
    expect(
      await promised({ authorization: `Bearer ${keyToken()}` }),
    ).toMatchObject({ list: true, get: true });
    storedKey();
    expect(await labKey()).toMatchObject({ get: true });
  });

  it("the answer carries availability alone, never the facts themselves", async () => {
    vi.stubEnv("ON_BEHALF_ISSUER", "beyondles-platform:staging");
    storedKey({ environment: "staging" });
    const { text } = await labKey();
    expect(text).not.toMatch(/beyondlesKeyId|keyHash|"staging"/);
    expect(text).not.toContain(hashApiKey(LAB_KEY));
  });
});
