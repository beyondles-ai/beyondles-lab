import { describe, expect, it } from "vitest";

import { brainTargetOf, brainTargetOfAll } from "@/lib/access/brain-target";
import {
  accessKeysOf,
  levelOf,
  parsePrincipal,
  type AccessThing,
  type Caller,
  type JudgedThing,
} from "@/lib/platform-client/core/access-list";

/**
 * Which brain a thing is written into (Dev #453, contract 24y.1). A mistake here
 * is a leak: a text in a brain whose readers cannot see the thing.
 */
const uuid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [ORG, OTHER_ORG, ANNA, BEN, SALES, HR] = [1, 2, 3, 4, 5, 6].map(uuid);
const LAB_PLACE = `group:product-admins:examplelab:${ORG}`;
const TEAM_PLACE = `group:team-managers:${SALES}`;

const COMPANY = { visibility: "organisation" };
const SALES_BRAIN = { visibility: "collection", collectionId: SALES };
const ANNAS_BRAIN = { visibility: "private", ownerUserId: ANNA };

let next = 100;
type Entries = readonly string[];
interface Spec extends Partial<AccessThing> {
  /** `<principal>=<level>`, as the package keeps them. */
  list?: Entries;
}

function thing({ list = [], ...spec }: Spec = {}): AccessThing {
  const ownerUserId = spec.ownerUserId === undefined ? ANNA : spec.ownerUserId;
  const managedBy = spec.managedBy ?? null;
  return {
    organisationId: ORG,
    type: "note",
    id: uuid(next++),
    inherits: false,
    parentId: null,
    accessVersion: 1,
    deletedAt: null,
    deletedBy: null,
    lockedAt: null,
    purgeAfter: null,
    ...spec,
    ownerUserId,
    managedBy,
    accessKeys: [
      // An old row may name a word where a person belongs. It has no key.
      ...accessKeysOf({
        ownerUserId: ownerUserId === "worker" ? null : ownerUserId,
        managedBy,
        entries: [],
      }),
      ...list,
    ],
  };
}
const inside = (parent: AccessThing, spec: Spec = {}) =>
  thing({ type: "note_section", parentId: parent.id, ...spec });

const EVERYBODY: Entries = [
  `user:${BEN}=see`,
  `user:${BEN}=use`,
  `user:${BEN}=change`,
  `group:team-managers:${HR}=change`,
  `group:examplelab:editors:${ORG}=change`,
  `svc:leadlab:${ORG}=use`,
  `runs:${ORG}=use`,
  `key:${uuid(8)}=change`,
  `thing:leadlab/lead/1=use`,
  `cap:${uuid(9)}=use`,
  "public=see",
  "public",
  "what is this",
  "",
];

describe("the brain of a thing", () => {
  it("is asked with principals the package knows, but for the last two", () => {
    expect(
      EVERYBODY.map((entry) => parsePrincipal(entry.split("=")[0]) !== null),
    ).toEqual(EVERYBODY.map((_, at) => at < EVERYBODY.length - 2));
  });

  it("is the owner's when nobody else is on the list", () => {
    expect(brainTargetOf(thing())).toEqual(ANNAS_BRAIN);
  });

  it.each(["see", "use", "change"])(
    "is the company's when the company may %s it, whatever else stands there",
    (level) => {
      for (const rest of [[], EVERYBODY, [`team:${SALES}=change`]])
        expect(
          brainTargetOf(thing({ list: [...rest, `org:${ORG}=${level}`] })),
        ).toEqual(COMPANY);
    },
  );

  it("is the team's with exactly one team", () => {
    expect(brainTargetOf(thing({ list: [`team:${SALES}=see`] }))).toEqual(
      SALES_BRAIN,
    );
  });

  it.each([...EVERYBODY, "all of them"])(
    "stays the team's next to %j",
    (entry) => {
      const others = entry === "all of them" ? EVERYBODY : [entry];
      expect(
        brainTargetOf(thing({ list: [...others, `team:${SALES}=see`] })),
      ).toEqual(SALES_BRAIN);
    },
  );

  it("is the owner's with two teams, also when one comes from what it lies in", () => {
    const list = [`team:${SALES}=see`, `team:${HR}=see`];
    expect(brainTargetOf(thing({ list }))).toEqual(ANNAS_BRAIN);
    const around = thing({ list: [list[0]] });
    expect(
      brainTargetOf(
        inside(around, { inherits: true, list: [list[1]] }),
        around,
      ),
    ).toEqual(ANNAS_BRAIN);
  });

  it("is the owner's with people, groups, machines or the public only", () => {
    for (const list of [EVERYBODY, ...EVERYBODY.map((one) => [one])])
      expect(brainTargetOf(thing({ list }))).toEqual(ANNAS_BRAIN);
  });

  it("is nobody's without an owner, with two teams or with none", () => {
    for (const list of [[], EVERYBODY, [`team:${SALES}=see`, `team:${HR}=see`]])
      expect(brainTargetOf(thing({ ownerUserId: null, list }))).toBeNull();
  });

  it("does not take the owner and the managers for entries", () => {
    const list = [`team:${SALES}=see`];
    expect(
      brainTargetOf(thing({ managedBy: `group:team-managers:${HR}`, list })),
    ).toEqual(SALES_BRAIN);
  });

  it("follows the list of a thing that belongs to a place", () => {
    const ofPlace = (managedBy: string, list: Entries) =>
      brainTargetOf(thing({ ownerUserId: null, managedBy, list }));
    expect(ofPlace(LAB_PLACE, [`org:${ORG}=see`])).toEqual(COMPANY);
    expect(ofPlace(TEAM_PLACE, [`team:${SALES}=see`])).toEqual(SALES_BRAIN);
  });

  it.each([LAB_PLACE, TEAM_PLACE])(
    "attack: the place %s alone brings no brain",
    (managedBy) => {
      expect(brainTargetOf(thing({ ownerUserId: null, managedBy }))).toBeNull();
    },
  );

  it("attack: an entry of another organisation decides nothing", () => {
    expect(brainTargetOf(thing({ list: [`org:${OTHER_ORG}=change`] }))).toEqual(
      ANNAS_BRAIN,
    );
    const elsewhere = { organisationId: OTHER_ORG };
    const report = thing({
      list: [`org:${ORG}=see`],
      sources: [
        { thing: thing({ ...elsewhere, list: [`org:${OTHER_ORG}=see`] }) },
      ],
    });
    expect(brainTargetOf(report)).toBeNull();
    expect(
      brainTargetOfAll([
        { thing: thing({ list: [`org:${ORG}=see`] }) },
        { thing: thing({ ...elsewhere, list: [`org:${OTHER_ORG}=see`] }) },
      ]),
    ).toBeNull();
  });

  it("throws for a part whose container nobody loaded, and never guesses", () => {
    const around = thing({ list: [`org:${ORG}=see`] });
    for (const inherits of [true, false])
      expect(() => brainTargetOf(inside(around, { inherits }))).toThrow(
        expect.objectContaining({ code: "PARENT_NOT_LOADED" }),
      );
  });

  it("is nobody's in the trash, locked or at rest, also when only the container is", () => {
    const list = [`org:${ORG}=see`];
    const now = new Date();
    for (const gone of [
      { deletedAt: now },
      { lockedAt: now },
      { held: true as const },
    ]) {
      expect(brainTargetOf(thing({ list, ...gone }))).toBeNull();
      const around = thing({ list, ...gone });
      for (const inherits of [true, false])
        expect(
          brainTargetOf(inside(around, { inherits, list }), around),
        ).toBeNull();
    }
  });
});

describe("the brain of what is made from others", () => {
  const ofCompany = (): JudgedThing => ({
    thing: thing({ list: [`org:${ORG}=see`] }),
  });
  const list = [`org:${ORG}=see`];

  it("attack: a private report over two things of the company is not the company's", () => {
    const report = thing({ sources: [ofCompany(), ofCompany()] });
    expect(brainTargetOf(report)).not.toEqual(COMPANY);
  });

  it("is the company's when its list and every source are", () => {
    const sources = [ofCompany(), ofCompany()];
    expect(brainTargetOf(thing({ list, sources }))).toEqual(COMPANY);
    expect(brainTargetOfAll(sources)).toEqual(COMPANY);
  });

  it("is nobody's when one source is private, in the trash or erased, or when there is none", () => {
    for (const other of [
      { thing: thing() },
      { thing: thing({ list, deletedAt: new Date() }) },
      null,
    ]) {
      const sources = [ofCompany(), other];
      expect(brainTargetOf(thing({ list, sources }))).toBeNull();
      expect(brainTargetOfAll(sources)).toBeNull();
      expect(brainTargetOfAll([...sources].reverse())).toBeNull();
    }
    expect(brainTargetOf(thing({ list, sources: [] }))).toBeNull();
    expect(brainTargetOfAll([])).toBeNull();
  });

  it("asks the sources of a source, and ends on a circle", () => {
    const middle = thing({ list, sources: [ofCompany(), { thing: thing() }] });
    expect(
      brainTargetOf(thing({ list, sources: [{ thing: middle }] })),
    ).toBeNull();
    const good = thing({ list, sources: [ofCompany()] });
    const twice = [{ thing: good }, { thing: good }];
    expect(brainTargetOf(thing({ list, sources: twice }))).toEqual(COMPANY);
    const around = thing({ list });
    around.sources = [{ thing: around }];
    expect(brainTargetOf(around)).toBeNull();
  });

  it("throws when nobody loaded the sources", () => {
    const report = thing({ list, sources: null });
    expect(() => brainTargetOf(report)).toThrow(
      expect.objectContaining({ code: "SOURCES_NOT_LOADED" }),
    );
  });
});

describe("the law", () => {
  /** A small generator of its own, so a red run can be repeated. */
  let seed = 453;
  const random = (below: number) => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor((seed / 2_147_483_648) * below);
  };
  const one = <T>(from: readonly T[]): T => from[random(from.length)];
  const levels = ["see", "use", "change"];
  const kinds = [
    ...[ORG, ORG, OTHER_ORG].map((id) => `org:${id}`),
    ...[SALES, SALES, HR].map((id) => `team:${id}`),
    ...[ANNA, BEN].map((id) => `user:${id}`),
    `group:team-managers:${SALES}`,
    `svc:leadlab:${ORG}`,
    "public",
    "nonsense",
  ];
  const randomSpec = (): Spec => ({
    ownerUserId: one([ANNA, ANNA, BEN, null, "worker"]),
    managedBy: one([null, null, LAB_PLACE, TEAM_PLACE]),
    list: Array.from(
      { length: random(4) },
      () => `${one(kinds)}=${one(levels)}`,
    ),
    ...(random(12) === 0
      ? one([
          { deletedAt: new Date() },
          { lockedAt: new Date() },
          { held: true as const },
          { organisationId: OTHER_ORG },
        ])
      : {}),
  });
  const randomOne = (depth: number): JudgedThing => {
    const parent = random(3) === 0 ? thing(randomSpec()) : null;
    const spec = randomSpec();
    const sources =
      depth > 0 && random(3) === 0
        ? {
            sources: Array.from({ length: random(3) + 1 }, () =>
              random(15) === 0 ? null : randomOne(depth - 1),
            ),
          }
        : {};
    const made =
      parent === null
        ? thing({ ...spec, ...sources })
        : inside(parent, { ...spec, ...sources, inherits: random(3) > 0 });
    return { thing: made, parent };
  };
  const only = (principal: string): Caller =>
    ({
      organisationId: ORG,
      principals: [principal],
      callerKind: "human",
    }) as unknown as Caller;

  it("whoever reads a brain sees everything that is written into it", () => {
    const found = { company: 0, team: 0, owner: 0, none: 0, made: 0 };
    for (let round = 0; round < 6_000; round += 1) {
      const { thing: made, parent } = randomOne(2);
      const target = brainTargetOf(made, parent);
      if (made.organisationId !== ORG) continue;
      if (target === null) {
        found.none += 1;
        continue;
      }
      const reader =
        target.visibility === "organisation"
          ? `org:${ORG}`
          : target.visibility === "collection"
            ? `team:${target.collectionId}`
            : `user:${target.ownerUserId}`;
      found[
        target.visibility === "organisation"
          ? "company"
          : target.visibility === "collection"
            ? "team"
            : "owner"
      ] += 1;
      if (made.sources) found.made += 1;
      expect(
        levelOf(made, ORG, only(reader), parent),
        JSON.stringify({ made, parent, target }),
      ).not.toBeNull();
    }
    // The generator reached every answer, else the law was not asked.
    for (const [name, count] of Object.entries(found))
      expect(count, name).toBeGreaterThan(50);
  });
});
