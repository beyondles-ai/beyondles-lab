/**
 * The contract test of the template with The Brain (Dev #453, T8b). The notes of
 * the template stay raw material and go nowhere, so the whole way is shown by a
 * test type of its own: a `specimen` with an access list and a follower that
 * writes its title and text. A `specimen_part` lies inside it and has no owner of
 * its own. Both tables are made here and dropped again.
 *
 * A Lab with a thing inside another one keeps a case for it: such a thing has
 * its owner from the one around it.
 *
 * A Lab copies this file, names its own cases and writes its own two request
 * files (tests/support/brain-contract.ts says how).
 *
 * The runs need the database (TEST_DATABASE_URL). CI runs them in the job with
 * the database, through tests/db/brain-contract.db.test.ts.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { BrainFollower } from "@/lib/access/brain-marks";

import {
  canonicalText,
  defineBrainContract,
  differences,
  madeUpProblems,
  writeRefusal,
  type ContractCase,
  type RequestFile,
} from "../support/brain-contract";

const lab = vi.hoisted(() => ({
  followers: {} as Record<string, unknown>,
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/access/hooks", async () => {
  const { brainHooks } = await import("@/lib/access/brain-marks");
  return {
    brainFollowers: lab.followers,
    memoryHooks: brainHooks(lab.followers as never),
  };
});
vi.mock("@/lib/access/registry", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/access/registry")>();
  const { defineAccessRegistry } =
    await import("@/lib/platform-client/core/access-list");
  const { note, note_section } = real.accessRegistry.types;
  return {
    ...real,
    accessRegistry: defineAccessRegistry({
      ...real.accessRegistry,
      types: {
        ...real.accessRegistry.types,
        specimen: {
          ...note,
          table: "contract_specimens",
          parts: ["specimen_part"],
          link: (id: string) => `/specimens/${encodeURIComponent(id)}`,
        },
        specimen_part: {
          ...note_section,
          table: "contract_specimen_parts",
          // The column keeps the name of the table it is copied from.
          parent: { ...note_section.parent!, type: "specimen" },
          link: (id: string) => `/specimens/parts/${encodeURIComponent(id)}`,
        },
      },
    }),
  };
});

const TITLE = "The pilot boat gets a green hull before the regatta.";
const CONTENT = "Decided at the harbour round: green, not white.";
const PEOPLE = {
  anna: { teams: ["harbour"] },
  ben: { teams: ["harbour"] },
  cara: {},
};
const REQUESTS = {
  today: "tests/contract/requests/today.json",
  target: "tests/contract/requests/target.json",
};
const fileOf = (path: string) =>
  JSON.parse(readFileSync(path, "utf8")) as RequestFile;

describe("the request files", () => {
  it.each(Object.values(REQUESTS))(
    "%s holds no id, name or text of a real customer",
    (path) => {
      const made = { people: Object.keys(PEOPLE), texts: [TITLE, CONTENT] };
      expect(madeUpProblems(fileOf(path), made)).toEqual([]);
    },
  );

  it("an id, a mail address, another name or another text would be found", () => {
    const file = fileOf(REQUESTS.today);
    const [name] = Object.keys(file.calls).filter(
      (one) => file.calls[one].body.content !== undefined,
    );
    file.people.mallory = {};
    file.calls[name].body.content = `mallory@customer.example ${randomUUID()}`;
    expect(
      madeUpProblems(file, {
        people: Object.keys(PEOPLE),
        texts: [TITLE, CONTENT],
      }),
    ).toEqual([
      "an id",
      "an address of mail",
      "person mallory",
      `content of ${name}`,
    ]);
  });

  it.each(Object.values(REQUESTS))(
    "%s is as the writer writes it, and names the commit it was made from",
    async (path) => {
      const file = fileOf(path);
      expect(file.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(file.written).toContain(file.commit);
      expect(readFileSync(path, "utf8")).toBe(await canonicalText(file, path));
    },
  );

  it("stays in the writer's form when the rename gives the Lab a longer name", async () => {
    const path = REQUESTS.today;
    const renamed = readFileSync(path, "utf8").replaceAll(
      "examplelab",
      "averyveryveryveryveryveryverylongnamedlab",
    );
    expect(await canonicalText(JSON.parse(renamed), path)).toBe(renamed);
  });

  it("a body with one field more than the file is red", () => {
    const file = fileOf(REQUESTS.target);
    const built = structuredClone(file);
    expect(differences(file, built)).toEqual([]);
    const [name] = Object.keys(built.calls);
    built.calls[name].body.tags = ["one-more"];
    expect(differences(file, built)).toEqual([
      expect.stringContaining(`call ${name} differs`),
    ]);
  });

  it("the switch writes neither in CI nor from a tree that is not clean", () => {
    expect(writeRefusal({ ci: "true", changes: "" })).toContain("CI");
    expect(writeRefusal({ ci: undefined, changes: " M src/x.ts" })).toContain(
      "clean",
    );
    expect(writeRefusal({ ci: undefined, changes: "\n" })).toBeNull();
  });
});

const url = process.env.TEST_DATABASE_URL?.trim();
if (url) process.env.DATABASE_URL = url;

describe.skipIf(!url)("the specimen of the template", async () => {
  if (!url) return;
  const { db } = await import("@/lib/db");
  const { __setAuditWriterForTests } = await import("@/lib/audit");
  const { withAccessTx } = await import("@/lib/access/executor");
  const { writeThing } = await import("@/lib/access/write");
  const { markThing } = await import("@/lib/access/brain-marks");
  const { followMarks } = await import("@/lib/access/brain-follow");
  const { actorOf } = await import("../db/actors");
  const { dropOrg, seedOrg } = await import("../db/seed");
  type SeededOrg = Awaited<ReturnType<typeof seedOrg>>;

  Object.assign(lab.followers, {
    specimen: {
      addressesOf: async (_sql, { id }) => [`specimen:${id}`],
      entriesOf: async (sql, { ref }) => {
        const [row] = await sql.query<{ title: string; body: string }>(
          `SELECT title, body FROM contract_specimens WHERE id = $1`,
          [ref.id],
        );
        return [
          {
            sourceRef: `specimen:${ref.id}`,
            kind: "decision",
            title: row.title,
            content: row.body,
          },
        ];
      },
    } satisfies BrainFollower,
    specimen_part: {
      addressesOf: async (_sql, { id }) => [`specimen_part:${id}`],
      entriesOf: async (sql, { ref }) => {
        const [row] = await sql.query<{ title: string; body: string }>(
          `SELECT title, body FROM contract_specimen_parts WHERE id = $1`,
          [ref.id],
        );
        return [
          {
            sourceRef: `specimen_part:${ref.id}`,
            kind: "decision",
            title: row.title,
            content: row.body,
          },
        ];
      },
    } satisfies BrainFollower,
  });

  const client = new Client({ connectionString: url });
  const orgs: SeededOrg[] = [];
  let restoreAudit: () => void = () => undefined;
  /** The run in hand: every `arrange` makes a company and a thing of its own. */
  let now: { org: string; anna: string; specimen: string };
  /** The part inside the thing of that run, where the case has one. */
  let part = "";

  const ref = () => ({
    type: "specimen",
    id: now.specimen,
    organisationId: now.org,
  });
  const asAnna = () => actorOf(now.org, { userId: now.anna });

  const arrange = async (
    entries: (ids: Record<string, string>) => [string, string][],
  ) => {
    const org = await seedOrg(client);
    orgs.push(org);
    const ids = {
      org: org.id,
      anna: randomUUID(),
      ben: randomUUID(),
      cara: randomUUID(),
      harbour: randomUUID(),
      specimen: randomUUID(),
    };
    const list = entries(ids);
    await client.query(
      `INSERT INTO contract_specimens (id, "organisationId", title, body, "ownerUserId", "createdBy", "accessKeys",
                                       "firstSharedAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, $5, $6, $7, now())`,
      [
        ids.specimen,
        org.id,
        TITLE,
        CONTENT,
        ids.anna,
        accessKeysOf({
          ownerUserId: ids.anna,
          managedBy: null,
          entries: list.map(([principal, level]) => ({
            principal,
            level,
          })) as never,
        }),
        list.length > 0 ? new Date() : null,
      ],
    );
    for (const [principal, level] of list)
      await client.query(
        `INSERT INTO access_entries (organisation_id, object_type, object_id, principal, level, granted_by)
         VALUES ($1, 'specimen', $2, $3, $4, $5)`,
        [org.id, ids.specimen, principal, level, ids.anna],
      );
    now = { org: org.id, anna: ids.anna, specimen: ids.specimen };
    return ids;
  };
  const { accessKeysOf } =
    await import("@/lib/platform-client/core/access-list");

  /** The content was saved: the Lab marks, in the transaction of the change. */
  const trigger = () =>
    withAccessTx(async (tx) => {
      await markThing(tx, lab.followers as never, ref());
    });
  /** The owner takes one entry off the list, as the dialog does it. */
  const remove = async (principal: string) => {
    const { caller } = await asAnna();
    const { rows } = await client.query(
      `SELECT "accessVersion" AS version FROM contract_specimens WHERE id = $1`,
      [now.specimen],
    );
    await withAccessTx((tx) =>
      writeThing(tx, {
        ref: ref(),
        caller,
        op: "patch",
        patch: {
          expectedVersion: rows[0].version as number,
          remove: [principal],
        },
        checked: new Map(),
      }),
    );
  };
  /** The owner throws it into the trash. */
  const takeBack = async () => {
    const { caller } = await asAnna();
    await withAccessTx((tx) =>
      writeThing(tx, { ref: ref(), caller, op: "trash" }),
    );
  };

  const partRef = () => ({
    type: "specimen_part",
    id: part,
    organisationId: now.org,
  });
  /** A part without a list and an owner of its own: it follows the thing around it. */
  const arrangePart = async (
    entries: (ids: Record<string, string>) => [string, string][],
  ) => {
    const ids = await arrange(entries);
    part = randomUUID();
    await client.query(
      `INSERT INTO contract_specimen_parts (id, "organisationId", "noteId", title, body, "createdBy", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, $6, now())`,
      [part, ids.org, ids.specimen, TITLE, CONTENT, ids.anna],
    );
    return { ...ids, part };
  };

  let shared = "";
  const specimen = {
    sourceRef: "specimen:{specimen}",
    trigger,
    takeBack,
  };
  const cases: ContractCase[] = [
    {
      ...specimen,
      name: "a thing with the list Anna and Ben",
      arrange: () => arrange((ids) => [[`user:${ids.ben}`, "see"]]),
      // A company on the old store knows no list of people: the owner alone, never the company.
      finds: ["anna"],
      hidden: ["ben", "cara"],
    },
    {
      ...specimen,
      name: "a thing of the whole company",
      arrange: async () => {
        const ids = await arrange((made) => [[`org:${made.org}`, "see"]]);
        shared = `org:${ids.org}`;
        return ids;
      },
      finds: ["anna", "ben", "cara"],
      hidden: [],
      narrow: () => remove(shared),
      narrowed: { finds: ["anna"], hidden: ["ben", "cara"] },
    },
    {
      ...specimen,
      name: "a thing of a team",
      arrange: async () => {
        const ids = await arrange((made) => [[`team:${made.harbour}`, "see"]]);
        shared = `team:${ids.harbour}`;
        return ids;
      },
      finds: ["anna", "ben"],
      hidden: ["cara"],
      narrow: () => remove(shared),
      narrowed: { finds: ["anna"], hidden: ["ben", "cara"] },
    },
    {
      name: "a part inside a thing of a team",
      sourceRef: "specimen_part:{part}",
      arrange: () => arrangePart((made) => [[`team:${made.harbour}`, "see"]]),
      trigger: () =>
        withAccessTx(async (tx) => {
          await markThing(tx, lab.followers as never, partRef());
        }),
      takeBack: async () => {
        const { caller } = await asAnna();
        await withAccessTx((tx) =>
          writeThing(tx, { ref: partRef(), caller, op: "trash" }),
        );
      },
      finds: ["anna", "ben"],
      hidden: ["cara"],
    },
  ];

  beforeAll(async () => {
    await client.connect();
    await client.query(`DROP TABLE IF EXISTS contract_specimens`);
    await client.query(
      `CREATE TABLE contract_specimens (LIKE notes INCLUDING ALL)`,
    );
    await client.query(`DROP TABLE IF EXISTS contract_specimen_parts`);
    await client.query(
      `CREATE TABLE contract_specimen_parts (LIKE note_sections INCLUDING ALL)`,
    );
    restoreAudit = __setAuditWriterForTests(async () => true);
  });
  afterAll(async () => {
    restoreAudit();
    for (const org of orgs) {
      await client.query(`DELETE FROM brain_marks WHERE organisation_id = $1`, [
        org.id,
      ]);
      await dropOrg(client, org);
    }
    await client.query(`DROP TABLE IF EXISTS contract_specimen_parts`);
    await client.query(`DROP TABLE IF EXISTS contract_specimens`);
    await client.end();
    await db.$disconnect();
  });

  defineBrainContract({
    about:
      "What a Lab built from the template sends for a test type of its own, a specimen with an access list: who may read it, a smaller circle, and taking it back. Every name and text is made up.",
    people: PEOPLE,
    requests: REQUESTS,
    drain: (at) => followMarks({ organisationId: now.org, now: at }),
    cases,
  });
});
