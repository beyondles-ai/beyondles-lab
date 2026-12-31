import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  originOf,
  principalsOf,
  type Caller,
  type PrincipalsMode,
} from "@/lib/platform-client/core/access-list";
import type { AccessContext } from "@/lib/platform-client/core/types";
import { brain, resetBrainClientForTests } from "@/lib/platform/memory";
import { createLabToolClient } from "@/lib/tool-door/lab-client";

/**
 * This Lab calls another product in the name of a person. A personal key acts as
 * a member here, and the next product must not give the full person back: the
 * request for the token says that a key stands behind the call.
 */
const PLATFORM = "https://platform.test";
const DOOR = "https://otherlab.test/api/mcp";
const ORG = "11111111-1111-4111-8111-111111111111";
const ANNA = "22222222-2222-4222-8222-222222222222";
const KEY = "33333333-3333-4333-8333-333333333333";

const ADMIN = {
  userId: ANNA,
  organisationId: ORG,
  orgRole: "admin",
  productRole: "product_admin",
  mayPublish: true,
  collections: [],
} as unknown as AccessContext;

const callerWith = (mode: PrincipalsMode): Promise<Caller> =>
  principalsOf(
    { ...ADMIN, source: mode === "session" ? "platform" : "api-key" },
    {
      productKey: "examplelab",
      mode,
      ...(mode === "key" ? { keyId: KEY, scopes: ["read"] } : {}),
    },
  );

let asked: Record<string, unknown>[];
let network: ReturnType<typeof vi.fn>;

beforeEach(() => {
  asked = [];
  network = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === `${PLATFORM}/api/registry/products`)
      return Response.json({
        success: true,
        data: { products: [{ key: "otherlab", toolDoorUrl: DOOR }] },
      });
    if (url === `${PLATFORM}/api/on-behalf/token`) {
      asked.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const expiresAt = new Date(Date.now() + 300_000).toISOString();
      return Response.json({
        success: true,
        data: { token: `token-${asked.length}`, expiresAt },
      });
    }
    if (url === DOOR)
      return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [] } });
    return Response.json({ success: true, data: { items: [] } });
  });
  resetBrainClientForTests();
  vi.stubEnv("PLATFORM_API_URL", PLATFORM);
  vi.stubEnv("PLATFORM_API_KEY", "service-key");
  vi.stubEnv("BRAIN_API_URL", "https://brain.test");
  vi.stubEnv("ON_BEHALF_ISSUER", "beyondles-platform:staging");
  vi.stubGlobal("fetch", network);
});

afterEach(() => {
  resetBrainClientForTests();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe.each([
  ["another Lab", "otherlab", "otherlab:read"],
  ["The Brain", "brain", "brain:read"],
] as const)("a call to %s", (_name, audience, word) => {
  async function call(caller: Caller): Promise<void> {
    const person = {
      organisationId: ORG,
      userId: ANNA,
      origin: originOf(caller, [word]),
    };
    if (audience === "brain") {
      const answer = await brain()?.recall(person, { query: "a question" });
      expect(answer).toEqual({ items: [] });
      return;
    }
    await createLabToolClient({
      platformApiUrl: PLATFORM,
      apiKey: "service-key",
    }).callTool({ ...person, audience, tool: "other_list" });
  }

  it("by personal key it asks for a key token", async () => {
    await call(await callerWith("key"));
    expect(asked).toEqual([
      {
        type: "key",
        audience,
        organisationId: ORG,
        userId: ANNA,
        keyId: KEY,
        scopes: [word],
      },
    ]);
  });

  it.each(["session", "token"] as const)(
    "with a %s it asks for the person",
    async (mode) => {
      await call(await callerWith(mode));
      expect(asked).toEqual([{ audience, organisationId: ORG, userId: ANNA }]);
    },
  );
});

describe("a call without an origin", () => {
  const person = { organisationId: ORG, userId: ANNA };

  it("to another Lab fails, and no token is asked for", async () => {
    const client = createLabToolClient({
      platformApiUrl: PLATFORM,
      apiKey: "service-key",
    });
    await expect(
      client.callTool({
        ...person,
        audience: "otherlab",
        tool: "other_list",
      } as never),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(asked).toEqual([]);
  });

  it("to The Brain fails, and no token is asked for", async () => {
    expect(
      await brain()?.recall(person as never, { query: "a question" }),
    ).toMatchObject({ failure: { code: "VALIDATION" } });
    expect(network).not.toHaveBeenCalled();
  });
});
