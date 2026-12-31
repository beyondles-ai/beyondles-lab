import { randomUUID } from "node:crypto";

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

import { seedThing } from "./actors";
import { testDatabaseUrl } from "./database-url";
import { migrationSql, schemaBefore } from "./own-schema";
import { dropOrg } from "./seed";

/**
 * One spelling of the organisation (Dev #453): an id that arrives in capitals is
 * the same organisation for the session, the lists, the derived keys, the
 * hand-over, the deletion and the export, and no row can hold another spelling.
 */
vi.mock("server-only", () => ({}));

const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;

const { db } = await import("@/lib/db");
const { sessionFromPayload } = await import("@/lib/auth");
const { ensureOrganisation } = await import("@/lib/rbac");
const { withAccessTx } = await import("@/lib/access/executor");
const { handOver } = await import("@/lib/access/hand-over");
const { deletePerson } =
  await import("@/server/services/platform-delete-member");
const { exportOrganisation } =
  await import("@/server/services/platform-export");

const MIGRATION = "0009_organisation_id_lower";

describe.skipIf(!url)("an organisation whose id comes in capitals", () => {
  const client = new Client({ connectionString: url });
  // One letter for certain: an id of digits only has no capitals.
  const inCapitals = () => `A${randomUUID().slice(1)}`.toUpperCase();
  const loud = inCapitals();
  const org = {
    id: loud.toLowerCase(),
    place: `group:product-admins:examplelab:${loud.toLowerCase()}`,
  };
  const [leaver, successor, colleague] = [
    randomUUID(),
    randomUUID(),
    randomUUID(),
  ];

  beforeAll(async () => {
    await client.connect();
  });
  beforeEach(async () => {
    for (const method of ["info", "warn", "error"] as const)
      vi.spyOn(console, method).mockImplementation(() => undefined);
    const session = sessionFromPayload({
      type: "access",
      userId: leaver,
      organisationId: loud,
      organisationSlug: "loud",
    });
    await ensureOrganisation(session!);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await dropOrg(client, org);
  });
  afterAll(async () => {
    await client.end();
    await db.$disconnect();
  });

  const ownerOf = async (id: string) =>
    (await db.note.findUnique({ where: { id } }))?.ownerUserId;
  const shared = () =>
    seedThing(client, org, {
      ownerUserId: leaver,
      entries: [[`user:${colleague}`, "see"]],
    });

  it("the first visit stores it in lower case, and the second finds the same one", async () => {
    const rows = await db.organisation.findMany({
      where: { id: { equals: loud, mode: "insensitive" } },
    });
    expect(rows.map(({ id }) => id)).toEqual([org.id]);
  });

  it("its things are handed over", async () => {
    const note = await shared();
    const moved = await withAccessTx((sql) =>
      handOver(sql, {
        organisationId: loud,
        type: "note",
        fromUserId: leaver,
        toUserId: successor,
      }),
    );
    expect(moved).toBe(1);
    expect(await ownerOf(note)).toBe(successor);
  });

  it("its person is erased: the private note goes, the shared one is the successor's", async () => {
    const [note, own] = [
      await shared(),
      await seedThing(client, org, { ownerUserId: leaver }),
    ];
    const answer = await deletePerson(loud, leaver, successor, randomUUID());
    expect(answer.failures).toEqual([]);
    expect(await ownerOf(note)).toBe(successor);
    expect(await ownerOf(own)).toBeUndefined();
  });

  it("the export holds its things: the same in both spellings, and only the echo differs", async () => {
    const ofAll = await seedThing(client, org, {
      ownerUserId: leaver,
      entries: [[`org:${org.id}`, "see"]],
    });
    // Shared with one colleague only: that is no thing of the whole organisation, in no spelling.
    const ofTwo = await shared();
    const [inCapital, inLower] = [
      await exportOrganisation(loud),
      await exportOrganisation(org.id),
    ];
    expect(inCapital.organisationId).toBe(loud);
    expect(inCapital.entities.notes).toMatchObject([{ id: ofAll }]);
    expect(inCapital.entities).toEqual(inLower.entities);
    expect(inCapital.omitted).toEqual(inLower.omitted);
    expect(JSON.stringify(inCapital)).not.toContain(ofTwo);
  });

  it("the database refuses another spelling", async () => {
    await expect(
      client.query(
        `INSERT INTO organisations (id, slug, name, "updatedAt") VALUES ($1, 'x', 'X', now())`,
        [inCapitals()],
      ),
    ).rejects.toThrow("organisations_id_lower");
  });

  it("the migration stops at one that is stored in capitals and changes nothing; without one it may run twice", async () => {
    const { client: before, close } = await schemaBefore(
      url as string,
      MIGRATION,
    );
    try {
      const id = inCapitals();
      await before.query(
        `INSERT INTO organisations (id, slug, name, "updatedAt") VALUES ($1, 'x', 'X', now())`,
        [id],
      );
      await expect(before.query(migrationSql(MIGRATION))).rejects.toThrow(
        "1 organisation(s) have an id that is not in lower case",
      );
      const { rows } = await before.query(`SELECT id FROM organisations`);
      expect(rows).toEqual([{ id }]);

      await before.query(`DELETE FROM organisations`);
      await before.query(migrationSql(MIGRATION));
      await before.query(migrationSql(MIGRATION));
      await expect(
        before.query(
          `INSERT INTO organisations (id, slug, name, "updatedAt") VALUES ($1, 'x', 'X', now())`,
          [id],
        ),
      ).rejects.toThrow("organisations_id_lower");
    } finally {
      await close();
    }
  });
});
