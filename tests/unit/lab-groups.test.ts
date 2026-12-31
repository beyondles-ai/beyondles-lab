import { afterEach, describe, expect, it, vi } from "vitest";

import type { OnBehalfClaimsAny } from "@/lib/doors/on-behalf";
import {
  callerFromClaims,
  keyPrincipals,
  type Caller,
} from "@/lib/platform-client/core/access-list";
import type { AccessContext } from "@/lib/platform-client/core/types";

import { labGroupProblems } from "../support/lab-groups-check";

/**
 * What a Lab with groups of its own hands in, and that the template hands in
 * nothing (Dev #453, N2, N25, N26). On real rows and through the real routes:
 * tests/db/lab-groups.db.test.ts.
 */
vi.mock("server-only", () => ({}));

const ORG = "11111111-1111-4111-8111-111111111111";
const ANNA = "33333333-3333-4333-8333-333333333333";
const TEAM = "44444444-4444-4444-8444-444444444444";
const CAP = "55555555-5555-4555-8555-555555555555";
const KEY = { id: "k-1", organisationId: ORG, scopes: ["read"] };
const READERS = `group:examplelab:readers:${ORG}`;

/** The files as they are, or with what a Lab wrote into its two files. */
async function load(
  names?: readonly string[],
  adminLike: readonly string[] = [],
) {
  vi.resetModules();
  if (names !== undefined) {
    vi.doMock("@/lib/access/machine-groups", () => ({
      GROUPS_WITHOUT_PERSON: names,
    }));
    vi.doMock("@/lib/access/lab-principals", () => ({
      ADMIN_LIKE_GROUPS: adminLike,
      // By his role in the Lab: a person who is a reader himself.
      labPrincipals: () => [READERS],
    }));
  }
  const { accessRegistry } = await import("@/lib/access/registry");
  return {
    registry: accessRegistry,
    ...(await import("@/lib/platform/access")),
  };
}
type Loaded = Awaited<ReturnType<typeof load>>;
afterEach(() => {
  vi.doUnmock("@/lib/access/machine-groups");
  vi.doUnmock("@/lib/access/lab-principals");
});

const ask = (
  { CALLER_OPTIONS, apiKeyAccessContext }: Loaded,
  claims: object,
  options: object = {},
): Promise<Caller> =>
  callerFromClaims(
    {
      org: ORG,
      cp: "horaizon",
      iat: Math.floor(Date.now() / 1000),
      ...claims,
    } as OnBehalfClaimsAny,
    {
      person: async (organisationId, createdByUserId) =>
        ({
          ...apiKeyAccessContext({ organisationId, createdByUserId }),
          collections: [{ id: TEAM, name: "Sales", isOwner: false }],
        }) as AccessContext,
      organisationHasProduct: async () => true,
    },
    { ...CALLER_OPTIONS, ...options },
  );
const run = (reach: string) => ({
  typ: "beyondles-obo-cap+jwt",
  cap: CAP,
  reach,
  owner: ANNA,
  run: "r-1",
  scp: ["examplelab:read"],
});

describe("the template has no groups of its own", () => {
  it("hands nothing in, so every answer is the one of before", async () => {
    const own = await import("@/lib/access/lab-principals");
    const { GROUPS_WITHOUT_PERSON } =
      await import("@/lib/access/machine-groups");
    expect(GROUPS_WITHOUT_PERSON).toEqual([]);
    const { audienceSources } = await import("@/server/access/sources");
    const { accessOutboxInput } = await import("@/server/access/outbox");
    const { accessService } = await import("@/server/access/service");
    for (const given of [
      own.membersOf,
      own.labGroupLabels,
      own.checkLabGroups,
      own.labGroups,
      own.leaving,
      own.personHadAccess,
      audienceSources.membersOf,
      accessOutboxInput().notices?.membersOf,
      accessService.personHadAccess,
    ])
      expect(given).toBeUndefined();
    // The one step the frame adds itself: it counts keys that name nobody, and does nothing else.
    expect(Object.keys(accessService.leaving ?? {})).toEqual(["inventory"]);
    const { companyKeyCaller } = await load();
    expect(companyKeyCaller(KEY)).toEqual(keyPrincipals(KEY));
  });
});

describe("a group that machines carry", () => {
  it("stands in the registry and in the options of the doors, from one constant", async () => {
    const { registry, CALLER_OPTIONS } = await load(["readers"]);
    expect(registry.groupsWithoutPerson).toEqual(["readers"]);
    expect(CALLER_OPTIONS.groupsWithoutPerson).toEqual(["readers"]);
  });

  it("goes to a company key and to a run of a team or the company", async () => {
    const lab = await load(["readers"]);
    expect(lab.companyKeyCaller(KEY).principals).toEqual([
      READERS,
      "key:k-1",
      `org:${ORG}`,
    ]);
    for (const claims of [
      run("org"),
      run(`team:${TEAM}`),
      { typ: "beyondles-obo-orgkey+jwt", key: CAP, cp: "leadlab" },
      { agt: { id: CAP, level: "organisation" } },
    ])
      expect(
        (await ask(lab, claims)).principals,
        JSON.stringify(claims),
      ).toContain(READERS);
  });

  it("goes to no run of a person, no service, no thing, and not with the old sight", async () => {
    const lab = await load(["readers"]);
    for (const [claims, options] of [
      [{ cp: "summarizelab" }, {}],
      [{ cp: "summarizelab" }, { oldSightWithoutPerson: true }],
      [
        {
          typ: "beyondles-obo-thing+jwt",
          cp: "leadlab",
          thing: "leadlab/lead/l1",
          scp: ["examplelab:read"],
        },
        {},
      ],
    ])
      expect((await ask(lab, claims!, options)).principals).not.toContain(
        READERS,
      );
    // A person carries what `labPrincipals` says and nothing from this list: nobody is a reader here.
    const nobody = { labPrincipals: () => [] };
    for (const claims of [
      run(`person:${ANNA}`),
      { sub: ANNA },
      { typ: "beyondles-obo-key+jwt", sub: ANNA, key: CAP, cp: "leadlab" },
      { agt: { id: CAP, level: "private", owner: ANNA } },
    ])
      expect(
        (await ask(lab, claims, nobody)).principals,
        JSON.stringify(claims),
      ).not.toContain(READERS);
    expect(lab.ownJobCaller(ORG).principals).not.toContain(READERS);
  });

  it("may be no group an admin role stands behind: the registry does not load", async () => {
    await expect(load(["leads"], ["leads"])).rejects.toThrow(
      /groupsWithoutPerson/,
    );
  });

  it.each([["group:hrlab:readers"], ["product-admins"], [`readers:${ORG}`]])(
    "is a name and never points elsewhere: %s",
    async (name) => {
      await expect(load([name])).rejects.toThrow(/groupsWithoutPerson/);
    },
  );
});

describe("the check for the files of a Lab", () => {
  const hook = () => undefined;
  const whole = {
    labGroups: hook,
    checkLabGroups: hook,
    labGroupLabels: hook,
    membersOf: hook,
  };
  const none = { registry: {}, options: {} };

  it("this Lab passes", async () => {
    const { registry, CALLER_OPTIONS } = await load();
    const own = await import("@/lib/access/lab-principals");
    expect(
      labGroupProblems(own, { registry, options: CALLER_OPTIONS }),
    ).toEqual([]);
  });

  it("a file from before these hooks passes, and one without a search too", () => {
    expect(labGroupProblems({}, none)).toEqual([]);
    expect(
      labGroupProblems({ membersOf: hook, labGroupLabels: hook }, none),
    ).toEqual([]);
    expect(labGroupProblems(whole, none)).toEqual([]);
  });

  it.each(["checkLabGroups", "labGroupLabels", "membersOf"] as const)(
    "a search without %s is red",
    (missing) => {
      expect(
        labGroupProblems({ ...whole, [missing]: undefined }, none),
      ).toEqual([expect.stringContaining(missing)]);
    },
  );

  it.each([
    [["readers"], undefined],
    [undefined, ["readers"]],
    [["readers"], ["readers", "leads"]],
  ])(
    "different names in the registry (%j) and at the doors (%j) are red",
    (inRegistry, atTheDoors) => {
      expect(
        labGroupProblems(
          {},
          {
            registry: { groupsWithoutPerson: inRegistry },
            options: { groupsWithoutPerson: atTheDoors },
          },
        ),
      ).toEqual([expect.stringContaining("groupsWithoutPerson")]);
    },
  );

  it("the same names in another order are the same", () => {
    expect(
      labGroupProblems(
        {},
        {
          registry: { groupsWithoutPerson: ["a", "b"] },
          options: { groupsWithoutPerson: ["b", "a"] },
        },
      ),
    ).toEqual([]);
  });
});
