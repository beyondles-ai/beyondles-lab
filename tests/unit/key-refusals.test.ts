import { createHash } from "node:crypto";

import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PLATFORM, TEST_ISSUER } from "../support/on-behalf";

vi.mock("server-only", () => ({}));
// A refused key never reaches the database: every use of it would throw here.
vi.mock("@/lib/db", () => ({ db: {} }));

import { POST as mcpRoute } from "@/app/api/mcp/route";
import { GET as listNotesRoute } from "@/app/api/v1/notes/route";
import type { DoorHost } from "@/lib/doors/door-host";
import {
  DENIAL_CACHE_MS,
  __resetKeyExchangeForTests,
  createKeyExchange,
} from "@/lib/tool-door/key-exchange";

/**
 * What a Lab says about a Beyondles key the platform refuses (contract 18.1,
 * ruling 24z.22 n). A refusal of the KEY is told as one and remembered. Only
 * what is nobody's fault but the Lab's or the platform's says "try again".
 */

const KEY = `bk_72093b0f_${createHash("sha256").update("refused").digest("base64url")}`;

const refusal = (status: number, code: string) =>
  Response.json(
    { success: false, error: { code, message: "refused" } },
    { status },
  );

function setup(status: number, code: string) {
  let clock = 1_800_000_000_000;
  const errors: string[] = [];
  const asked = vi.fn(async () => refusal(status, code));
  const host: DoorHost = {
    platformApiUrl: () => PLATFORM,
    platformApiKey: () => "service-key",
    onBehalfIssuer: () => TEST_ISSUER,
    now: () => clock,
    fetch: asked,
    logger: {
      log: () => undefined,
      warn: () => undefined,
      error: (line) => errors.push(line),
    },
  };
  const exchange = createKeyExchange({ host, audience: "examplelab" });
  return {
    asked,
    errors,
    advance: (ms: number) => {
      clock += ms;
    },
    run: () => exchange.exchange(KEY, { clientAddress: "203.0.113.7" }),
  };
}

/**
 * Every refusal of `POST /api/keys/exchange` that is about the key, as the
 * platform sends it. Read from platform-api: `src/routes/keys.js` (the route
 * `/exchange`, each `deny(...)`, and KEY_INVALID for an unknown key) and
 * `src/keys/orgkey.js` (`exchangeForOrganisation`, whose refusals below 503 the
 * route passes on with `deny`). A Lab cannot read that repository, so a code
 * that is new there is added here and in `KEY_DENIALS`.
 */
const ABOUT_THE_KEY = [
  [401, "KEY_INVALID", 401, "unauthorized"],
  [401, "KEY_FROZEN", 401, "key_frozen"],
  [403, "ORG_NOT_ALLOWED_FOR_KEY", 401, "unauthorized"],
  [403, "ORGANISATION_INACTIVE", 401, "unauthorized"],
  [403, "KEY_OWNER_NOT_MEMBER", 401, "unauthorized"],
  [403, "KEY_NO_SCOPE_FOR_PRODUCT", 401, "unauthorized"],
  [403, "KEY_AUDIENCE_ENDED", 403, "key_audience_ended"],
  [403, "AUDIENCE_NOT_RELEASED", 403, "lab_not_released"],
  [400, "TOKEN_TOO_LARGE", 401, "unauthorized"],
] as const;

/** The Lab's own setting, or the platform itself: from the same two files. */
const NOT_ABOUT_THE_KEY = [
  [400, "VALIDATION"],
  [403, "CALLER_NOT_REGISTERED"],
  [403, "CALLER_NOT_ALLOWED"],
  [403, "KEY_AUDIENCE_NOT_CALLER"],
  [500, "INTERNAL"],
  [503, "ON_BEHALF_NOT_CONFIGURED"],
  [503, "KEYS_NOT_MIGRATED"],
  [503, "REGISTRY_NOT_MIGRATED"],
  [503, "MEMBERSHIP_SOURCE_NOT_CONFIGURED"],
  [503, "MEMBERSHIP_SOURCE_UNAVAILABLE"],
  [503, "MEMBERSHIP_SOURCE_OUTDATED"],
] as const;

describe("a refusal that is about the key", () => {
  it.each(ABOUT_THE_KEY)(
    "platform %i %s -> door %i %s, asked once, no error line",
    async (platformStatus, platformCode, status, code) => {
      const t = setup(platformStatus, platformCode);
      const first = await t.run();
      expect(first).toMatchObject({ ok: false, status, code });
      expect(await t.run()).toEqual(first);
      expect(t.asked).toHaveBeenCalledTimes(1);
      expect(t.errors).toEqual([]);
    },
  );

  it("is remembered for a minute and then asked again", async () => {
    const t = setup(401, "KEY_FROZEN");
    await t.run();
    t.advance(DENIAL_CACHE_MS - 1);
    await t.run();
    expect(t.asked).toHaveBeenCalledTimes(1);
    t.advance(1);
    await t.run();
    expect(t.asked).toHaveBeenCalledTimes(2);
  });

  it("a frozen and an ended key each have a sentence of their own, and neither says who left", async () => {
    const said: string[] = [];
    for (const [status, code] of [
      [401, "KEY_FROZEN"],
      [403, "KEY_AUDIENCE_ENDED"],
      [401, "KEY_INVALID"],
    ] as const) {
      const answer = await setup(status, code).run();
      if (answer.ok) throw new Error("expected a refusal");
      said.push(answer.message);
    }
    expect(new Set(said).size).toBe(3);
    for (const message of said)
      expect(message).not.toMatch(
        /person|owner|member|created it|left|return/i,
      );
  });
});

describe("a refusal that is not about the key", () => {
  it.each(NOT_ABOUT_THE_KEY)(
    "platform %i %s -> 503, never remembered",
    async (platformStatus, platformCode) => {
      const t = setup(platformStatus, platformCode);
      expect(await t.run()).toMatchObject({
        ok: false,
        status: 503,
        code: "key_check_unavailable",
      });
      await t.run();
      expect(t.asked).toHaveBeenCalledTimes(2);
    },
  );

  it("a code that only looks like a member of the table is no refusal of the key", async () => {
    for (const code of ["constructor", "toString"]) {
      expect(await setup(403, code).run()).toMatchObject({
        status: 503,
        code: "key_check_unavailable",
      });
    }
  });
});

describe("both doors say it", () => {
  let answer: () => Response;
  const fetched = vi.fn(async (url: string) => {
    if (url === `${PLATFORM}/api/keys/exchange`) return answer();
    throw new Error(`unexpected fetch ${url}`);
  });

  beforeEach(() => {
    for (const [name, value] of Object.entries({
      PLATFORM_API_URL: PLATFORM,
      PLATFORM_API_KEY: "service-key",
      ON_BEHALF_ISSUER: TEST_ISSUER,
      NEXT_PUBLIC_PLATFORM_URL: "https://suite.test",
      JWT_SECRET: "",
      ALLOW_LOCAL_JWT: "",
    }))
      vi.stubEnv(name, value);
    fetched.mockClear();
    vi.stubGlobal("fetch", fetched);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    __resetKeyExchangeForTests();
  });

  it.each([
    [401, "KEY_FROZEN", "key_frozen", -32001],
    [403, "KEY_AUDIENCE_ENDED", "key_audience_ended", -32002],
  ] as const)(
    "%i %s at /api/v1 and at /api/mcp, with one question to the platform",
    async (status, platformCode, code, rpcCode) => {
      answer = () => refusal(status, platformCode);
      const rest = await listNotesRoute(
        new NextRequest("http://lab.test/api/v1/notes", {
          headers: { "x-api-key": KEY },
        }),
      );
      expect(rest.status).toBe(status);
      const { error } = (await rest.json()) as {
        error: { code: string; message: string };
      };
      expect(error.code).toBe(code);

      const mcp = await mcpRoute(
        new NextRequest("http://lab.test/api/mcp", {
          method: "POST",
          headers: { "x-api-key": KEY, "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/list",
          }),
        }),
      );
      expect(mcp.status).toBe(status);
      expect(await mcp.json()).toMatchObject({
        error: { code: rpcCode, message: error.message },
      });
      expect(fetched).toHaveBeenCalledTimes(1);
      expect(console.error).not.toHaveBeenCalled();
    },
  );
});
