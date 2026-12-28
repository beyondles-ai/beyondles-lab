import { NextRequest } from "next/server";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

import type {
  LeavingStep,
  SqlExecutor,
} from "@/lib/platform-client/core/access-list";

import { PLATFORM } from "../support/on-behalf";

/**
 * A company key knows who made it (Dev #453, ruling 24z.22 b), and that is known
 * inside only: no door, no log line and no right comes from it. On real rows,
 * with the departure and the deletion: tests/db/company-key-maker.db.test.ts.
 */
vi.mock("server-only", () => ({}));

const h = vi.hoisted(() => ({
  session: null as Record<string, unknown> | null,
  apiKey: {
    create: vi.fn<(args: unknown) => Promise<{ id: string }>>(async () => ({
      id: "key-1",
    })),
    findUnique: vi.fn<(args: unknown) => Promise<unknown>>(async () => null),
    update: vi.fn(async () => ({})),
  },
}));
vi.mock("@/lib/db", () => ({ db: { apiKey: h.apiKey } }));
// The closed writes stand in tests/db/pause.db.test.ts.
vi.mock("@/lib/access/maintenance", () => ({
  assertWritesOpen: async () => undefined,
  writesClosed: async () => false,
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ set: vi.fn(), delete: vi.fn() }),
  headers: async () => new Headers(),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT ${url}`);
  },
  unstable_rethrow: () => undefined,
}));
vi.mock("@/lib/rbac", async (original) => ({
  ...(await original<typeof import("@/lib/rbac")>()),
  requireFreshAccessOrNull: async () => h.session,
}));

import { machineActor } from "@/lib/actor";
import { callLogSub, requireApiKey } from "@/lib/api-auth";
import { hashApiKey } from "@/lib/api-keys";
import { auditActorOf } from "@/lib/audit";
import { API_KEY_PREFIX } from "@/lib/lab";
import { __clearAccessCacheForTests } from "@/lib/platform/access";
import { __resetRateLimitForTests } from "@/lib/rate-limit";
import { __resetReleaseGateForTests } from "@/lib/tool-door/release-gate";
import {
  COMPANY_KEYS_WITHOUT_MAKER,
  countingKeysWithoutMaker,
} from "@/server/access/keys-without-maker";
import { createApiKeyAction } from "@/server/actions/api-keys";
import { createApiKey } from "@/server/services/api-keys";

const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ANNA = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const KEY = "66666666-6666-4666-8666-666666666661";
const PLAIN = `${API_KEY_PREFIX}${"a".repeat(43)}`;

beforeEach(() => {
  vi.clearAllMocks();
  for (const method of ["log", "warn", "error"] as const)
    vi.spyOn(console, method).mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const written = () =>
  (h.apiKey.create.mock.calls[0]![0] as { data: Record<string, unknown> }).data;

describe("who made a company key is written down", () => {
  const key = {
    organisationId: ORG,
    name: "Nightly",
    kind: "worker",
    scopes: ["read"],
  } as const;

  it("the action hands over the person who is signed in, and nothing of the form", async () => {
    h.session = {
      organisationId: ORG,
      isAdmin: true,
      access: { userId: ANNA },
    };
    const form = new FormData();
    form.set("name", "Nightly");
    form.set("madeBy", "somebody else");
    form.set("createdByUserId", "somebody else");
    await expect(createApiKeyAction(form)).rejects.toThrow(
      "REDIRECT /settings",
    );
    expect(written()).toMatchObject({ kind: "WORKER", createdByUserId: ANNA });
  });

  it("in the spelling the departure looks for", async () => {
    await createApiKey({ ...key, madeBy: ANNA.toUpperCase() });
    expect(written().createdByUserId).toBe(ANNA);
  });

  it.each([undefined, null, "", " "])(
    "nobody named (%j) is nobody, not an empty name",
    async (madeBy) => {
      await createApiKey({ ...key, madeBy });
      expect(written().createdByUserId).toBeNull();
    },
  );
});

describe("the maker stays inside", () => {
  beforeEach(() => {
    __clearAccessCacheForTests();
    __resetRateLimitForTests();
    __resetReleaseGateForTests();
    for (const [name, value] of Object.entries({
      JWT_SECRET: "",
      ALLOW_LOCAL_JWT: "",
      NEXT_PUBLIC_PLATFORM_URL: "https://suite.test",
      PLATFORM_API_URL: PLATFORM,
      PLATFORM_API_KEY: "examplelab-service-key",
    }))
      vi.stubEnv(name, value);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (address: string) =>
        address.startsWith(`${PLATFORM}/api/registry/released`)
          ? Response.json({
              success: true,
              data: {
                organisationId: ORG,
                product: "examplelab",
                kind: "lab",
                released: true,
              },
            })
          : new Response("", { status: 404 }),
      ),
    );
  });
  const called = (createdByUserId: string | null) => {
    h.apiKey.findUnique.mockResolvedValue({
      id: KEY,
      name: "Nightly",
      organisationId: ORG,
      keyHash: hashApiKey(PLAIN),
      createdByUserId,
      kind: "WORKER",
      scopes: ["read"],
      createdAt: new Date("2026-12-01"),
      lastUsedAt: new Date(),
      revokedAt: null,
      frozenAt: null,
    });
    return requireApiKey(
      new NextRequest("http://lab.test/api/v1/notes", {
        headers: { "x-api-key": PLAIN },
      }),
    );
  };

  it("a call with it names no person, in the log, the protocol and the caller", async () => {
    const key = await called(ANNA);
    expect(key).toMatchObject({ kind: "worker", keyId: KEY });
    expect(key.createdByUserId).toBeNull();
    expect(callLogSub(key)).toBeNull();
    const actor = machineActor(key);
    expect(actor).toMatchObject({ door: "worker", personUserId: null });
    expect(auditActorOf(actor)).toEqual({ system: true });
    expect(JSON.stringify(key)).not.toContain(ANNA);
  });

  it("and opens exactly what a key without a maker opens", async () => {
    const [made, old] = [await called(ANNA), await called(null)];
    expect(made).toEqual(old);
    expect(made.caller.principals).toEqual([`key:${KEY}`, `org:${ORG}`]);
  });
});

describe("the step of the Lab with the count of old keys around it", () => {
  const who = {
    caseId: "1",
    organisationId: ORG.toUpperCase(),
    userId: ANNA,
    adminUserId: "2",
  };
  /** The database answers with these keys, and keeps what it was asked. */
  const asked: unknown[][] = [];
  const holding = (keys: { id: string; name: string }[]): SqlExecutor => ({
    query: async <Row>(_sql: string, params: readonly unknown[]) => {
      asked.push([...params]);
      return keys as unknown as Row[];
    },
  });
  const OLD = { id: KEY, name: "Nightly" };
  beforeEach(() => {
    asked.length = 0;
  });

  it("without a step of the Lab: the number, and one line with id and name", async () => {
    const step = countingKeysWithoutMaker(undefined);
    expect(await step.inventory?.(holding([OLD]), who)).toEqual({
      [COMPANY_KEYS_WITHOUT_MAKER]: 1,
    });
    expect(asked).toEqual([[ORG]]);
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining("ACCESS_KEYS_WITHOUT_MAKER"),
      { keys: [OLD] },
    );
    expect(step.execute).toBeUndefined();
    expect(step.reinstate).toBeUndefined();
  });

  it("nothing to say about: no line", async () => {
    const step = countingKeysWithoutMaker(undefined);
    expect(await step.inventory?.(holding([]), who)).toEqual({
      [COMPANY_KEYS_WITHOUT_MAKER]: 0,
    });
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("the word is one the shared package takes", () => {
    expect(COMPANY_KEYS_WITHOUT_MAKER).toMatch(/^[a-z][a-z_]{1,39}$/);
  });

  it("the Lab's own three functions run as before, on their own object", async () => {
    class Own implements LeavingStep {
      readonly ran: string[] = [];
      async inventory() {
        this.ran.push("inventory");
        return { open_work: 3 };
      }
      async execute() {
        this.ran.push("execute");
        return { code: "NOT_NOW" };
      }
      async reinstate() {
        this.ran.push("reinstate");
      }
    }
    const own = new Own();
    const step = countingKeysWithoutMaker(own);
    const tx = holding([OLD]);
    expect(await step.inventory?.(tx, who)).toEqual({
      open_work: 3,
      [COMPANY_KEYS_WITHOUT_MAKER]: 1,
    });
    expect(
      await step.execute?.(tx, { ...who, successorUserId: null }),
    ).toEqual({ code: "NOT_NOW" });
    await step.reinstate?.(tx, who);
    expect(own.ran).toEqual(["inventory", "execute", "reinstate"]);
  });

  it("attack: what the Lab answers wrongly is not made right, and its error is not swallowed", async () => {
    // The shared package refuses anything that is no plain object with 503.
    const wrong = [4] as unknown as Record<string, number>;
    const answering = (inventory: LeavingStep["inventory"]) =>
      countingKeysWithoutMaker({ inventory }).inventory?.(holding([OLD]), who);
    expect(await answering(async () => wrong)).toBe(wrong);
    await expect(
      answering(async () => {
        throw new Error("no table");
      }),
    ).rejects.toThrow("no table");
  });
});
