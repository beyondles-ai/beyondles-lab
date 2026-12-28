import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { intlServer } from "../support/render-page";
import { setWorldEnv } from "../db/access-world";
import { testDatabaseUrl } from "../db/database-url";
import { KEY_SCOPES } from "./key-form";
import type { LabWorld } from "./world";

/**
 * A Lab without any listed type (Dev #453): the two nightly access jobs and the
 * leak suite over a registry with `types: {}`, on a real database. The functions
 * are those of this Lab that name no type, the worker keys. The screens and the
 * compile proof: tests/unit/no-types.test.ts.
 */
const h = vi.hoisted(() => ({ cookie: () => null as string | null }));
vi.mock("@/lib/access/registry", async () => {
  const { defineAccessRegistry } =
    await import("@/lib/platform-client/core/access-list");
  const { ADMIN_LIKE_GROUPS } = await import("@/lib/access/lab-principals");
  return {
    accessRegistry: defineAccessRegistry({
      productKey: "examplelab",
      adminLikeGroups: ADMIN_LIKE_GROUPS,
      types: {},
    }),
    SHARED_BEFORE_THE_LISTS: {},
  };
});
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next-intl/server", () => intlServer);
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) =>
      /auth-token/.test(name) && h.cookie() !== null
        ? { name, value: h.cookie() }
        : undefined,
    set: () => undefined,
    delete: () => undefined,
  }),
  headers: async () => new Headers(),
}));
vi.mock("next/navigation", async (original) => ({
  ...(await original<typeof import("next/navigation")>()),
  useRouter: () => ({ refresh: () => undefined }),
}));

const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;
setWorldEnv();
for (const name of ["API", "MCP", "ON_BEHALF"])
  process.env[`${name}_RATE_LIMIT_PER_MINUTE`] = "0";

const { labWorld, cookie } = await import("./world");
h.cookie = () => cookie.getStore() ?? null;
const kit = await import("../access-kit");
const rule = await import("@/lib/platform-client/core/access-list");
const { accessRegistry } = await import("@/lib/access/registry");
const { labPrincipals, ADMIN_LIKE_GROUPS } =
  await import("@/lib/access/lab-principals");
const { db } = await import("@/lib/db");
const { FUNCTIONS } = await import("@/server/functions.manifest");
const { accessPurgeJob } = await import("@/server/jobs/access-purge");
const { ACCESS_JOBS } = await import("@/server/jobs/access-jobs");
const { accessReconcileJob } = await import("@/server/jobs/access-reconcile");

const { listApiKeys, createApiKey, revokeApiKey } = FUNCTIONS;
const WITHOUT_TYPE = { listApiKeys, createApiKey, revokeApiKey };

describe.skipIf(!url)("a Lab without any listed type", () => {
  beforeEach(() => {
    for (const method of ["warn", "log", "error"] as const)
      vi.spyOn(console, method).mockImplementation(() => undefined);
  });
  afterEach(() => void vi.restoreAllMocks());
  afterAll(async () => {
    vi.unstubAllGlobals();
    await db.$disconnect();
  });

  it("its two nightly jobs run and answer zeros", async () => {
    expect(accessRegistry.types).toEqual({});
    expect(await accessPurgeJob(new Date())).toEqual({
      counts: { purged: 0, skipped: 0, waiting: 0 },
    });
    expect(await accessReconcileJob(new Date())).toEqual({
      counts: {
        checked: 0,
        repaired: 0,
        orphans_deleted: 0,
        owner_problems: 0,
      },
    });
  });

  /** The suite over the real doors, or over doors a test has changed. */
  const run = async (change: (world: LabWorld) => LabWorld = (one) => one) => {
    const world = labWorld(url as string, "rest");
    const said: string[] = [];
    try {
      const leaks = await kit.runLeakSuite({
        manifest: WITHOUT_TYPE,
        registry: accessRegistry,
        rule: rule as never,
        world: change(world),
        keyScopes: KEY_SCOPES,
        labPrincipals: labPrincipals as never,
        adminLikeGroups: ADMIN_LIKE_GROUPS,
        log: (line) => void said.push(line),
      });
      return { leaks: leaks.map(({ message }) => message), said };
    } finally {
      await world.close();
    }
  };

  it("every nightly job the template has runs over it and answers zeros, the one for The Brain too", async () => {
    // Of this suite alone; what an earlier file left behind is not asked about here.
    await db.brainMark.deleteMany();
    for (const { name, run } of ACCESS_JOBS) {
      const { counts, ...rest } = await run(new Date());
      expect(rest, name).toEqual({});
      expect(Object.keys(counts).length, name).toBeGreaterThan(0);
      expect(new Set(Object.values(counts)), name).toEqual(new Set([0]));
    }
    expect(ACCESS_JOBS.map(({ name }) => name)).toContain("brain-follow");
  });

  it("the leak suite calls every one of its functions and finds nothing", async () => {
    const { leaks, said } = await run();
    expect(leaks).toEqual([]);
    expect(said).toEqual([
      "[leak-suite] no type has a list: 3 of 3 functions were called.",
    ]);
  }, 120_000);

  it("a door that lets everybody in is found, so the green above says something", async () => {
    const { leaks } = await run((world) => ({
      ...world,
      call: async () => ({ status: 200, body: [] }),
    }));
    for (const fn of Object.keys(WITHOUT_TYPE))
      expect(leaks).toContainEqual(expect.stringContaining(fn));
  }, 120_000);
});
