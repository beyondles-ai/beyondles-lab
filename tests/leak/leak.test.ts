import {
  afterAll,
  afterEach,
  beforeAll,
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
import type { Leak } from "../access-kit";
import type { Call, LabWorld } from "./world";

/**
 * The leak suite of the shared access kit on this Lab (contract 20.3): 26
 * callers, every function of the manifest, a thing in every state. Twice: once
 * with programs at `/api/v1`, once with agents at `/api/mcp`.
 */
const h = vi.hoisted(() => ({ cookie: () => null as string | null }));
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
const { ORG1, ORG2, PEOPLE, callerOf, leakActors, leakCast } =
  await import("../access-kit/actors");
const rule = await import("@/lib/platform-client/core/access-list");
const { accessRegistry } = await import("@/lib/access/registry");
// The options the doors of this Lab use, so test and product cannot differ.
const { CALLER_OPTIONS } = await import("@/lib/platform/access");
const {
  labPrincipals,
  adminLikeGroups,
  groupsWithoutPerson,
  oldSightWithoutPerson,
} = CALLER_OPTIONS;
const { db } = await import("@/lib/db");
const { ALL_SCOPES, onBehalfScopes } = await import("@/lib/scopes");
const { FUNCTIONS } = await import("@/server/functions.manifest");
const { ACCESS_EXCLUSIONS } = await import("@/server/access-exclusions");

const NO_TOOL = "This function has no tool. The run through /api/v1 asks it.";
const withoutTool = Object.entries(FUNCTIONS)
  .filter(([, entry]) => "excluded" in entry.mcp)
  .map(([fn]) => fn);

/** What this Lab lets a token do that carries no scopes, asked from the rule its doors use. */
const SCOPE_FALLBACK = {
  all: onBehalfScopes({ personUserId: "somebody", scp: undefined }),
  withoutPerson: onBehalfScopes({ personUserId: null, scp: undefined }),
};

/**
 * A token of an old agent of a team or of the company, and of a service, names
 * no person and carries no scopes. The Lab gives it `read` and `write` and
 * nothing beyond, so a function with a scope of its own
 * refuses it before it looks at anything.
 */
const NOBODY_BEHIND_IT = [
  "service",
  "old agent, team",
  "old agent, organisation",
];
const EXTRA_SCOPE = Object.entries(FUNCTIONS)
  .filter(([, entry]) =>
    (entry.scopes as readonly string[]).some(
      (scope) => !SCOPE_FALLBACK.withoutPerson.some((one) => one === scope),
    ),
  )
  .map(([fn]) => fn);

/** What the key form offers, and what a function names. A door of its own may read a scope no function names. */
const words = [
  ...new Set([
    ...ALL_SCOPES,
    ...Object.values(FUNCTIONS).flatMap(
      (entry) => entry.scopes as readonly string[],
    ),
  ]),
].sort();
const scopes = {
  allScopes: words,
  readScopes: ["read"],
  keyScopes: KEY_SCOPES,
};
const cast = leakCast(scopes);
const actors = leakActors({
  ...scopes,
  productKey: "examplelab",
  thingType: "note",
});

describe.skipIf(!url)("nobody learns of a thing he may not see", () => {
  beforeEach(() => {
    for (const method of ["warn", "log", "error"] as const)
      vi.spyOn(console, method).mockImplementation(() => undefined);
  });
  afterEach(() => void vi.restoreAllMocks());
  afterAll(async () => {
    vi.unstubAllGlobals();
    await db.$disconnect();
  });

  describe.each(["rest", "mcp"] as const)("machines through %s", (machines) => {
    let world: LabWorld;
    let leaks: Leak[];
    let during: Call[];

    beforeAll(async () => {
      for (const method of ["warn", "log", "error"] as const)
        vi.spyOn(console, method).mockImplementation(() => undefined);
      world = labWorld(url as string, machines);
      leaks = await kit.runLeakSuite({
        manifest: FUNCTIONS,
        registry: accessRegistry,
        rule: rule as never,
        world,
        keyScopes: KEY_SCOPES,
        exclusions: ACCESS_EXCLUSIONS,
        fallback: SCOPE_FALLBACK,
        labPrincipals: labPrincipals as never,
        adminLikeGroups,
        oldSightWithoutPerson,
        skip:
          machines === "mcp"
            ? withoutTool.map((fn) => ({ fn, reason: NO_TOOL }))
            : [],
        read: {
          countVisibleNotes: (body) => ({
            count:
              typeof body === "string"
                ? shownCount(body)
                : (body as { count: number }).count,
          }),
        },
      });
      during = [...world.calls];
    }, 280_000);
    afterAll(() => world.close());

    const none = (mine: (leak: Leak) => boolean) => {
      const found = leaks.filter(mine).map((leak) => leak.message);
      expect(found.slice(0, 20), `${found.length} leak(s)`).toEqual([]);
    };
    it.each(Object.entries(kit.LEAK_CHECKS))("%s: %s", (check) =>
      none((leak) => leak.check === check),
    );
    it.each(Object.keys(FUNCTIONS))("%s", (fn) =>
      none((leak) => leak.fn === fn),
    );

    it("a key and a token that may do everything carry every scope of the key form", async () => {
      const keys = await db.apiKey.findMany({
        where: { organisationId: ORG1, name: "leak" },
      });
      const full = keys.filter(({ scopes: held }) =>
        words.every((scope) => held.includes(scope)),
      );
      // An ordinary member, an admin of the organisation, an admin of the product, and the company.
      // The read-only ones stay read-only.
      expect(
        full
          .map(({ kind, createdByUserId }) => `${kind} ${createdByUserId}`)
          .sort(),
      ).toEqual(
        [
          `USER ${PEOPLE.anna}`,
          `USER ${PEOPLE.olga}`,
          `USER ${PEOPLE.hanna}`,
          "WORKER null",
        ].sort(),
      );
      expect(keys.some(({ scopes: held }) => held.length === 1)).toBe(true);
      expect(world.tokenScopes.size).toBeGreaterThan(0);
      for (const held of world.tokenScopes)
        expect(held.split(" ")).toEqual(expect.arrayContaining(words));
    });

    it("who has nobody behind it is refused by the scope, with the same bytes for every id", () => {
      for (const fn of EXTRA_SCOPE.filter((one) => one !== "expireNotes")) {
        for (const actor of NOBODY_BEHIND_IT) {
          const answers = new Set(
            during
              .filter((call) => call.fn === fn && call.actor === actor)
              .map(({ status, body }) => JSON.stringify([status, body])),
          );
          expect([...answers], `${fn} ${actor}`).toHaveLength(1);
          expect([...answers][0]).toContain("insufficient_scope");
        }
      }
    });

    // The kit judges this list too (`inside`). This is the second count, from the rows of the database.
    it("the sections of a note: exactly the ones the rule gives, for everybody", async () => {
      const rows = await db.noteSection.findMany({
        where: { organisationId: { in: [ORG1, ORG2] } },
        include: { note: true },
      });
      const inside = new Set(rows.map((row) => row.noteId));
      let seen = 0;
      for (const actor of actors) {
        const caller = await callerOf(rule as never, cast, actor, {
          productKey: "examplelab",
          labPrincipals: labPrincipals as never,
          adminLikeGroups,
          groupsWithoutPerson,
          oldSightWithoutPerson,
          coveredCapability: (org, capability, starter) =>
            world.database(org)((tx) =>
              rule.coveredCapability(
                tx,
                accessRegistry,
                org,
                capability,
                starter,
              ),
            ),
        });
        const own = {
          organisationId: actor.organisationId,
          principals: [],
          ...caller,
        } as never;
        for (const noteId of inside) {
          const parts = rows.filter((row) => row.noteId === noteId);
          const note = rule.thingFromRow(
            accessRegistry,
            "note",
            parts[0].note,
            parts[0].organisationId,
          );
          const level =
            caller === null
              ? null
              : rule.levelOf(note, actor.organisationId, own);
          const expected =
            level === null
              ? []
              : parts
                  .filter(
                    (row) =>
                      rule.levelOf(
                        rule.thingFromRow(
                          accessRegistry,
                          "note_section",
                          row,
                          row.organisationId,
                        ),
                        actor.organisationId,
                        own,
                        note,
                      ) !== null,
                  )
                  .map((row) => row.id);
          const { status, body } = await world.call(
            { ...FUNCTIONS.listNoteSections, id: "listNoteSections" } as never,
            actor,
            { noteId },
          );
          expect(status < 300, `${actor.name} ${status}`).toBe(level !== null);
          const text = JSON.stringify(body);
          expect(
            rows
              .filter((row) => text.includes(row.id))
              .map((row) => row.id)
              .sort(),
            actor.name,
          ).toEqual(expected.sort());
          seen += expected.length;
        }
      }
      expect(seen).toBeGreaterThan(50);
    }, 120_000);

    it.runIf(machines === "rest")(
      "the nightly job runs for a worker key of this Lab that may delete, and for nobody else",
      async () => {
        const passed: string[] = [];
        for (const actor of actors.filter(
          (one) => one.signIn.kind !== "session",
        )) {
          const { status } = await world.call(
            { ...FUNCTIONS.expireNotes, id: "expireNotes" } as never,
            actor,
            { dryRun: "yes" },
          );
          if (status < 300) passed.push(actor.name);
          else expect([401, 403], actor.name).toContain(status);
        }
        expect(passed).toEqual(["company key"]);
      },
    );
  });
});

/** The figure on the start page. */
function shownCount(html: string): number {
  const found = /by-app-stat-value[^>]*>(\d+)</.exec(html);
  if (!found) throw new Error("the start page shows no figure");
  return Number(found[1]);
}
