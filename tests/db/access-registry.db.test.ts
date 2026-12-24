import { randomUUID } from "node:crypto";

import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { testDatabaseUrl } from "./database-url";
import {
  dropOrg,
  seedEntry,
  seedNote,
  seedOrg,
  seedSection,
  type SeededOrg,
} from "./seed";

/**
 * The registry against the real tables (contract 10.7), the one transaction of
 * the lists, and the one way to a level: a thing that is missing, foreign, in
 * the trash, locked or not shared answers the same.
 */
const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;

const { withAccessTx } = await import("@/lib/access/executor");
const { noteBadges } = await import("@/lib/access/labels");
const { openThing, requireThing } = await import("@/lib/access/load");
const { accessRegistry } = await import("@/lib/access/registry");
const { db } = await import("@/lib/db");
const { assertInTransaction, servicePrincipals, keyPrincipals } =
  await import("@/lib/platform-client/core/access-list");
const { apiKeyAccessContext, personCaller } =
  await import("@/lib/platform/access");

describe.skipIf(!url)("the access registry on the database", () => {
  const client = new Client({ connectionString: url });
  const [anna, ben, cleo] = [randomUUID(), randomUUID(), randomUUID()];
  let org: SeededOrg;
  let other: SeededOrg;

  const callerOf = async (userId: string, organisationId = org.id) =>
    personCaller(
      {
        ...apiKeyAccessContext({ organisationId, createdByUserId: userId }),
        orgRole: "member",
        productRole: "user",
      },
      { mode: "key" },
    );

  beforeAll(async () => {
    await client.connect();
    org = await seedOrg(client);
    other = await seedOrg(client);
  });
  afterAll(async () => {
    await dropOrg(client, org);
    await dropOrg(client, other);
    await client.end();
    await db.$disconnect();
  });

  it("finds every registered column in the database", async () => {
    const { rows } = await client.query(
      `SELECT table_name || '.' || column_name AS name FROM information_schema.columns WHERE table_schema = current_schema()`,
    );
    const real = new Set(rows.map((row) => row.name as string));
    const { companyKeys } = accessRegistry;
    const registered = [
      ...Object.values(accessRegistry.types).flatMap((type) =>
        [
          ...Object.values(type.columns),
          type.titleColumn,
          type.parent?.column ?? null,
        ]
          .filter((column) => column !== null)
          .map((column) => `${type.table}.${column}`),
      ),
      ...[
        companyKeys?.organisationColumn,
        companyKeys?.creatorColumn,
        companyKeys?.frozenAtColumn,
      ].map((column) => `${companyKeys?.table}.${column}`),
    ];
    expect(registered.length).toBeGreaterThan(30);
    expect(registered.filter((name) => !real.has(name))).toEqual([]);
  });

  it("runs in one transaction, and takes everything back when the work throws", async () => {
    await withAccessTx((sql) => assertInTransaction(sql));
    const id = await seedNote(client, org, {
      ownerUserId: anna,
      title: "Before",
    });
    await expect(
      withAccessTx(async (sql, tx) => {
        await tx.note.update({ where: { id }, data: { title: "After" } });
        // Both views are the same transaction: `sql` reads what `tx` wrote.
        const seen = await sql.query<{ title: string }>(
          `SELECT title FROM notes WHERE id = $1`,
          [id],
        );
        expect(seen).toEqual([{ title: "After" }]);
        throw new Error("stop");
      }),
    ).rejects.toThrow("stop");
    expect(
      (await client.query(`SELECT title FROM notes WHERE id = $1`, [id]))
        .rows[0].title,
    ).toBe("Before");
  });

  it("answers the same for missing, foreign, trashed, locked and not shared", async () => {
    const hers = { ownerUserId: anna, accessKeys: [`user:${anna}=own`] };
    const open = await seedNote(client, org, hers);
    const trashed = await seedNote(client, org, {
      ...hers,
      accessKeys: [`user:${ben}=change`, `user:${anna}=own`],
    });
    await client.query(`UPDATE notes SET "deletedAt" = now() WHERE id = $1`, [
      trashed,
    ]);
    const locked = await seedNote(client, org, {
      ...hers,
      accessKeys: [`user:${ben}=change`, `user:${anna}=own`],
    });
    await client.query(`UPDATE notes SET "lockedAt" = now() WHERE id = $1`, [
      locked,
    ]);
    const foreign = await seedNote(client, other, {
      ownerUserId: ben,
      accessKeys: [`user:${ben}=own`],
    });

    const him = await callerOf(ben);
    await withAccessTx(async (sql) => {
      const answers = [];
      for (const id of [
        open,
        trashed,
        locked,
        foreign,
        randomUUID(),
        "no id'; --",
      ]) {
        expect(await openThing(sql, him, "note", id), id).toBeNull();
        answers.push(
          await requireThing(sql, him, "note", id, "see").catch(
            (e: Error & { code: string }) => [e.name, e.code, e.message],
          ),
        );
      }
      expect(new Set(answers.map((one) => JSON.stringify(one))).size).toBe(1);
      expect(answers[0]).toEqual(["ServiceError", "not_found", "Not found."]);
      expect(
        (await requireThing(sql, await callerOf(anna), "note", open, "own"))
          .level,
      ).toBe("owner");
    });
  });

  it("refuses below the level with 403, never with 404, once the thing is seen", async () => {
    const id = await seedNote(client, org, {
      ownerUserId: anna,
      accessKeys: [`user:${anna}=own`, `user:${ben}=see`],
    });
    const him = await callerOf(ben);
    await withAccessTx(async (sql) => {
      expect((await requireThing(sql, him, "note", id, "see")).level).toBe(
        "see",
      );
      for (const min of ["use", "change", "own"] as const) {
        await expect(
          requireThing(sql, him, "note", id, min),
          min,
        ).rejects.toMatchObject({ code: "forbidden" });
      }
    });
  });

  it("follows the note for a section, until the section has a list of its own", async () => {
    const noteId = await seedNote(client, org, {
      ownerUserId: anna,
      accessKeys: [`user:${anna}=own`, `user:${ben}=change`],
    });
    const follows = await seedSection(client, org, noteId);
    const own = await seedSection(client, org, noteId, {
      ownerUserId: cleo,
      accessKeys: [`user:${cleo}=own`],
    });
    const read = async (userId: string, id: string) =>
      withAccessTx(async (sql) =>
        openThing(sql, await callerOf(userId), "note_section", id),
      );
    expect((await read(ben, follows))?.level).toBe("change");
    expect(await read(ben, own)).toBeNull();
    expect((await read(cleo, own))?.level).toBe("owner");
    expect(await read(cleo, follows)).toBeNull();
    await client.query(`UPDATE notes SET "deletedAt" = now() WHERE id = $1`, [
      noteId,
    ]);
    expect(await read(ben, follows)).toBeNull();
    expect(await read(cleo, own)).toBeNull();
  });

  it("badges the notes a caller sees, and leaves the others out", async () => {
    const mine = await seedNote(client, org, {
      ownerUserId: anna,
      accessKeys: [`user:${anna}=own`],
    });
    const shared = await seedNote(client, org, {
      ownerUserId: anna,
      accessKeys: [`user:${anna}=own`, `user:${ben}=see`],
    });
    const company = await seedNote(client, org, {
      ownerUserId: anna,
      accessKeys: [`user:${anna}=own`, `org:${org.id}=see`],
    });
    const open = await seedNote(client, org, {
      ownerUserId: anna,
      accessKeys: [`user:${anna}=own`],
    });
    await seedEntry(client, org, "note", open, "public", "see");
    const all = [mine, shared, company, open, randomUUID()];
    expect(
      Object.fromEntries(await noteBadges(await callerOf(anna), all)),
    ).toEqual({
      [mine]: "only_you",
      [shared]: "shared",
      [company]: "whole_company",
      [open]: "public",
    });
    expect(
      Object.fromEntries(await noteBadges(await callerOf(ben), all)),
    ).toEqual({ [shared]: "shared", [company]: "whole_company" });
    expect([
      ...(await noteBadges(await callerOf(anna, other.id), all)).keys(),
    ]).toEqual([]);
    expect([
      ...(
        await noteBadges(
          keyPrincipals({ id: "k-1", organisationId: org.id, scopes: [] }),
          all,
        )
      ).keys(),
    ]).toEqual([company]);
    expect([
      ...(
        await noteBadges(servicePrincipals("examplelab", org.id), all)
      ).keys(),
    ]).toEqual([]);
    expect((await noteBadges(await callerOf(anna), [])).size).toBe(0);
  });
});
