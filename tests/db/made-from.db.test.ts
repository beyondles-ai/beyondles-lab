import { randomUUID } from "node:crypto";

import { Client } from "pg";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import type { BrainFollower } from "@/lib/access/brain-marks";
import type { ThingRef } from "@/lib/platform-client/core/access-list";

import { seedThing } from "./actors";
import { testDatabaseUrl } from "./database-url";
import { dropOrg, seedOrg, type SeededOrg } from "./seed";

/**
 * Something made from things leaves The Brain only when EVERY source names it
 * (Dev #453). `madeFromGaps` asks the followers of a Lab about one made thing on
 * real rows. Shown here on two that the template has not: a `report`, which is no
 * type of the registry, and a `digest`, which is one with `sources`.
 */
const lab = vi.hoisted(() => ({
  sources: [] as ({ type: string; id: string } | null)[],
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/access/registry", async (original) => {
  const real = await original<typeof import("@/lib/access/registry")>();
  const { defineAccessRegistry } =
    await import("@/lib/platform-client/core/access-list");
  const { note, note_section } = real.accessRegistry.types;
  return {
    ...real,
    accessRegistry: defineAccessRegistry({
      productKey: real.accessRegistry.productKey,
      types: {
        note,
        note_section,
        digest: {
          table: "digests",
          columns: "camel",
          titleColumn: "title",
          usable: false,
          allowed: { user: "change" },
          link: (id) => `/digests/${id}`,
          labels: { en: "Digest", de: "Auszug" },
          retention: "deletable",
          sources: async (_tx, ids) =>
            new Map(ids.map((id) => [id, lab.sources])),
        },
      },
    }),
  };
});

const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;

const { db } = await import("@/lib/db");
const { fromPg } = await import("@/lib/platform-client/core/access-list");
const { madeFromGaps } = await import("../support/made-from-check");

describe.skipIf(!url)(
  "what is made from things is named by each of them",
  () => {
    const client = new Client({ connectionString: url });
    const sql = fromPg(client);
    let org: SeededOrg;
    let other: SeededOrg;
    let note: string;
    let part: string;

    const writes: BrainFollower = {
      addressesOf: async (_sql, { type, id }) => [`${type}:${id}`],
      entriesOf: async () => [],
    };
    const names =
      (...types: string[]): BrainFollower["alsoMark"] =>
      async (_sql, { organisationId }) =>
        types.map((type) => ({ type, id: "r1", organisationId }));
    const madeFrom: BrainFollower["madeFrom"] = async (
      _sql,
      { organisationId },
    ) =>
      lab.sources.map((one) =>
        one === null ? null : { ...one, organisationId },
      );

    /** Both kinds of made thing, so that each case is asked for the two. */
    const gaps = async (
      followers: Record<string, BrainFollower>,
      type: "report" | "digest",
    ) => {
      const ref: ThingRef = { type, id: "r1", organisationId: org.id };
      const made = type === "report" ? { ...writes, madeFrom } : writes;
      return madeFromGaps(sql, { [type]: made, ...followers }, ref);
    };

    beforeAll(async () => {
      await client.connect();
      org = await seedOrg(client);
      other = await seedOrg(client);
      note = await seedThing(client, org, { ownerUserId: randomUUID() });
      part = await seedThing(client, org, { noteId: note });
    });
    beforeEach(() => {
      lab.sources = [
        { type: "note", id: note },
        { type: "note_section", id: part },
      ];
    });
    afterAll(async () => {
      await dropOrg(client, org);
      await dropOrg(client, other);
      await client.end();
      await db.$disconnect();
    });

    describe.each(["report", "digest"] as const)("a %s", (type) => {
      it("is fine when every source names it", async () => {
        const also = { ...writes, alsoMark: names(type) };
        expect(await gaps({ note: also, note_section: also }, type)).toEqual(
          [],
        );
        lab.sources = [{ type: "note", id: note }, null];
        expect(await gaps({ note: also }, type)).toEqual([]);
      });

      it("the source that does not name it is said, although another one does", async () => {
        const also = { ...writes, alsoMark: names(type) };
        expect(await gaps({ note: also, note_section: writes }, type)).toEqual([
          expect.stringContaining(`note_section does not name ${type}`),
        ]);
      });

      it("attack: a part that names it does not speak for the note around it, whatever the example holds", async () => {
        const also = { ...writes, alsoMark: names(type) };
        const red = [expect.stringContaining(`note does not name ${type}`)];
        const bare = await seedThing(client, org, {
          ownerUserId: randomUUID(),
        });
        // A note without sections would mark nothing, so a note with one is no excuse.
        for (const id of [note, bare])
          for (const alsoMark of [
            undefined,
            names("letter"),
            // As the template's note does: its sections, and they name the thing.
            async () => [
              { type: "note_section", id: part, organisationId: org.id },
            ],
          ]) {
            lab.sources = [
              { type: "note", id },
              { type: "note_section", id: part },
            ];
            expect(
              await gaps(
                {
                  note: { ...writes, alsoMark },
                  note_section: also,
                  letter: also,
                },
                type,
              ),
            ).toEqual(red);
          }
      });

      it("a source that names another thing of the same type does not count", async () => {
        const alsoMark: BrainFollower["alsoMark"] = async (_s, ref) => [
          { type, id: "r2", organisationId: ref.organisationId },
        ];
        lab.sources = [{ type: "note", id: note }];
        expect(await gaps({ note: { ...writes, alsoMark } }, type)).toEqual([
          expect.stringContaining(`note does not name ${type}`),
        ]);
      });

      it("a source without a follower is said, never thrown", async () => {
        const also = { ...writes, alsoMark: names(type) };
        expect(await gaps({ note: also }, type)).toEqual([
          expect.stringContaining("note_section has no follower"),
        ]);
      });

      it("a thing without one living source proves nothing", async () => {
        const also = { ...writes, alsoMark: names(type) };
        const theirs = await seedThing(client, other, {
          ownerUserId: randomUUID(),
        });
        for (const sources of [
          [],
          [null],
          [{ type: "note", id: randomUUID() }],
          [{ type: "note", id: theirs }],
        ]) {
          lab.sources = sources;
          expect(await gaps({ note: also, note_section: also }, type)).toEqual([
            expect.stringContaining("proves nothing"),
          ]);
        }
      });
    });

    it("a thing that says nowhere what it is made from proves nothing", async () => {
      const ref = { type: "report", id: "r1", organisationId: org.id };
      expect(await madeFromGaps(sql, { report: writes }, ref)).toEqual([
        expect.stringContaining("proves nothing"),
      ]);
    });
  },
);
