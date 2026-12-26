import { randomUUID } from "node:crypto";

import { NextRequest } from "next/server";
import { Client } from "pg";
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

import { accessWorld, setWorldEnv, KEYS } from "./access-world";
import { seedThing } from "./actors";
import { testDatabaseUrl } from "./database-url";
import { dropOrg, seedOrg, type SeededOrg } from "./seed";

/**
 * What an organisation admin finds in the export (contract 24d.6, HOST-CONTRACT
 * 9.7): the things of the organisation, and with `X-Exported-By` what this one
 * person sees anyway. Never the private note of a colleague, nor a row that
 * says it exists.
 */
vi.mock("server-only", () => ({}));
const lab = vi.hoisted(() => ({ files: null as unknown }));
vi.mock("@/server/services/platform-export-files", () => ({
  get EXPORT_FILES() {
    return lab.files;
  },
}));

const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;
setWorldEnv();

const { db } = await import("@/lib/db");
const { __clearAccessCacheForTests } = await import("@/lib/platform/access");
const { GET } = await import("@/app/api/platform/export/route");
const { scopeOfExported } = await import("@/lib/access/export-scope");

describe.skipIf(!url)("the tenant export and the lists", () => {
  const client = new Client({ connectionString: url });
  const [anna, admin] = [randomUUID(), randomUUID()];
  let org: SeededOrg;
  const world = accessWorld(() => org.id);
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    await client.connect();
    org = await seedOrg(client);
    const note = (name: string, seed: Parameters<typeof seedThing>[2]) =>
      seedThing(client, org, { title: `note ${name}`, ...seed }).then(
        (id) => void (ids[name] = id),
      );
    await note("private", { ownerUserId: anna });
    await note("trashedPrivate", {
      ownerUserId: anna,
      deletedAt: new Date(),
      deletedBy: anna,
    });
    await note("forAdmin", {
      ownerUserId: anna,
      entries: [[`user:${admin}`, "see"]],
    });
    await note("forAll", {
      ownerUserId: anna,
      entries: [[`org:${org.id}`, "see"]],
    });
    await note("ofTheLab", { managedBy: org.place });
    await note("trashedOfTheLab", {
      managedBy: org.place,
      deletedAt: new Date(),
    });
    await note("partOfPrivate", { noteId: ids.private });
    await note("partOfAll", { noteId: ids.forAll });
    await note("ownPartInAll", { noteId: ids.forAll, ownerUserId: anna });
    await note("ownPartInLab", { noteId: ids.ofTheLab, ownerUserId: anna });
    await note("sharedPartOfPrivate", {
      noteId: ids.private,
      ownerUserId: anna,
      entries: [[`org:${org.id}`, "see"]],
    });
    // Rows about a note everybody sees. All but the first name one that is not exported.
    const consent = (usedBy: string) =>
      client.query(
        `INSERT INTO access_consents (id, organisation_id, object_type, object_id, used_by, slot_or_kind, circle, requested_by)
         VALUES (gen_random_uuid(), $1, 'note', $2, $3, 'entry', '{}', $4)`,
        [org.id, ids.forAll, usedBy, anna],
      );
    await consent(`thing:examplelab/note/${ids.ofTheLab}`);
    await consent(`thing:leadlab/lead/${randomUUID()}`);
    await consent(`thing:examplelab/note/${ids.private}`);
    await client.query(
      `INSERT INTO access_events (id, organisation_id, object_type, object_id, action, actor_user_id, after)
       VALUES (gen_random_uuid(), $1, 'note', $2, 'access.consent_given', $3, $4)`,
      [org.id, ids.forAll, anna, { usedBy: `thing:examplelab/note/${ids.private}` }],
    );
    for (const id of [ids.private, ids.forAll]) {
      await client.query(
        `INSERT INTO access_events (id, organisation_id, object_type, object_id, action, actor_user_id) VALUES ($1, $2, 'note', $3, 'access.changed', $4)`,
        [randomUUID(), org.id, id, anna],
      );
      await client.query(
        `INSERT INTO access_pending_entries (organisation_id, object_type, object_id, principal, level, asked_by) VALUES ($1, 'note', $2, $3, 'see', $4)`,
        [org.id, id, `user:${randomUUID()}`, anna],
      );
    }
  });
  beforeEach(() => {
    __clearAccessCacheForTests();
    world.platform = "ok";
    world.people = new Map([
      [anna, {}],
      [admin, { admin: true }],
    ]);
    world.fetch.mockClear();
    vi.stubGlobal("fetch", world.fetch);
    for (const method of ["warn", "error"] as const)
      vi.spyOn(console, method).mockImplementation(() => undefined);
  });
  afterEach(() => {
    lab.files = null;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await dropOrg(client, org);
    await client.end();
    await db.$disconnect();
  });

  const exported = async (exportedBy?: string, key: string = KEYS.read) => {
    const headers = {
      "x-api-key": key,
      ...(exportedBy === undefined ? {} : { "x-exported-by": exportedBy }),
    };
    const res = await GET(
      new NextRequest(
        `http://lab.test/api/platform/export?organisationId=${org.id}`,
        { headers },
      ),
    );
    const text = await res.text();
    return {
      status: res.status,
      text,
      names: Object.keys(ids)
        .filter((name) => text.includes(ids[name]!))
        .sort(),
    };
  };
  const OF_THE_ORGANISATION = [
    "forAll",
    "ofTheLab",
    "partOfAll",
    "sharedPartOfPrivate",
    "trashedOfTheLab",
  ];

  it("holds the things of the organisation, and no trace of anybody's private ones", async () => {
    const answer = await exported();
    expect(answer.status).toBe(200);
    expect(answer.names).toEqual(OF_THE_ORGANISATION);
    for (const title of [
      "note private",
      "note forAdmin",
      "note ownPartInAll",
      "note partOfPrivate",
    ])
      expect(answer.text).not.toContain(title);
    const { data } = JSON.parse(answer.text) as {
      data: { scope: string; entities: Record<string, unknown[]> };
    };
    expect(data.scope).toBe("organisation");
    expect(
      [
        data.entities.access_entries,
        data.entities.access_consents,
        data.entities.access_events,
        data.entities.access_pending_entries,
      ].map((rows) => rows?.length),
    ).toEqual([2, 1, 1, 1]);
    // Everybody reads this section, nobody else knows of the note around it.
    expect(data.entities.note_sections).toContainEqual(
      expect.objectContaining({ id: ids.sharedPartOfPrivate, noteId: null }),
    );
    expect(data.entities.note_sections).toContainEqual(
      expect.objectContaining({ id: ids.partOfAll, noteId: ids.forAll }),
    );
  });

  it("adds what the exporting person sees, and nothing of others", async () => {
    const answer = await exported(admin);
    expect(answer.names).toEqual([...OF_THE_ORGANISATION, "forAdmin"].sort());
    expect(JSON.parse(answer.text).data.scope).toBe(
      "organisation-and-exporter",
    );
  });

  it("a malformed id, or somebody who is no member, adds nothing", async () => {
    for (const nobody of ["not-an-id", "", `${anna}, ${admin}`, randomUUID()]) {
      const answer = await exported(nobody);
      expect([answer.status, answer.names], nobody).toEqual([
        200,
        OF_THE_ORGANISATION,
      ]);
    }
  });

  it("the header opens nothing without the key", async () => {
    expect(await exported(anna, "wrong")).toMatchObject({
      status: 401,
      names: [],
    });
    expect(world.fetch).not.toHaveBeenCalled();
  });

  it("answers 503 when nobody can tell who exports, never a smaller file that looks whole", async () => {
    world.platform = "down";
    expect(await exported(admin)).toMatchObject({ status: 503, names: [] });
  });

  const omitted = (text: string) => JSON.parse(text).data.omitted as unknown;

  it("says how many things it left out, one number for a table and nothing else", async () => {
    const lines = (notes: number, sections: number) => [
      { table: "notes", rows: notes, reason: "not-shared" },
      { table: "note_sections", rows: sections, reason: "not-shared" },
    ];
    // Rows of the access tables are not counted: that would tell how a private note is shared.
    expect(omitted((await exported()).text)).toEqual(lines(3, 3));
    // What the exporting person sees is in the file, so it is not missing.
    expect(omitted((await exported(admin)).text)).toEqual(lines(2, 3));
    expect(omitted((await exported(randomUUID())).text)).toEqual(lines(3, 3));
  });

  it("has no such field when nothing is missing, nor for an organisation this Lab never saw", async () => {
    const open = await seedOrg(client);
    try {
      await seedThing(client, open, { title: "open", managedBy: open.place });
      for (const id of [open.id, randomUUID()]) {
        const res = await GET(
          new NextRequest(
            `http://lab.test/api/platform/export?organisationId=${id}`,
            { headers: { "x-api-key": KEYS.read } },
          ),
        );
        expect(res.status).toBe(200);
        expect((await res.json()).data).not.toHaveProperty("omitted");
      }
    } finally {
      await dropOrg(client, open);
    }
  });

  it("counts at the moment of the rows: a note written while the export runs is not one left out", async () => {
    const writer = new Client({ connectionString: url });
    await writer.connect();
    let late: string | undefined;
    try {
      // The export has read its notes and waits for the sections.
      await writer.query("BEGIN");
      await writer.query("LOCK TABLE note_sections IN ACCESS EXCLUSIVE MODE");
      const answer = exported();
      await vi.waitFor(async () => {
        const { rows } = await client.query(
          `SELECT 1 FROM pg_locks WHERE NOT granted AND relation = 'note_sections'::regclass
              AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
        );
        expect(rows).toHaveLength(1);
      });
      late = await seedThing(client, org, { title: "late", ownerUserId: anna });
      await writer.query("COMMIT");
      expect(omitted((await answer).text)).toContainEqual({
        table: "notes",
        rows: 3,
        reason: "not-shared",
      });
    } finally {
      await writer.end();
      await client.query(`DELETE FROM notes WHERE id = $1`, [late]);
    }
  });

  it("packs a file only when its thing is in the export: one set for rows and files", async () => {
    const orphan = randomUUID();
    const sections = [
      "partOfPrivate",
      "partOfAll",
      "ownPartInAll",
      "ownPartInLab",
      "sharedPartOfPrivate",
    ];
    lab.files = async function* (
      organisationId: string,
      data: Parameters<typeof scopeOfExported>[0],
    ) {
      const scope = scopeOfExported(data);
      const stored = [
        ...Object.entries(ids).map(([name, id]) => ({
          name,
          type: sections.includes(name)
            ? ("note_section" as const)
            : ("note" as const),
          id,
        })),
        { name: "orphan", type: "note" as const, id: orphan },
        { name: "noRow", type: "note" as const, id: null },
      ];
      for (const file of stored)
        if (scope.has(file.type, file.id))
          yield {
            organisationId,
            path: `${file.name}.txt`,
            read: async () => new TextEncoder().encode(`text of ${file.name}`),
          };
    };
    const packed = async (exportedBy?: string) =>
      [
        ...(await exported(exportedBy)).text.matchAll(
          /text of ([A-Za-z]+?)(?=PK|[^A-Za-z])/g,
        ),
      ]
        .map(([, name]) => name)
        .sort();
    expect(await packed()).toEqual(OF_THE_ORGANISATION);
    expect(await packed(admin)).toEqual(
      [...OF_THE_ORGANISATION, "forAdmin"].sort(),
    );
  });
});
