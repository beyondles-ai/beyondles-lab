import { randomUUID } from "node:crypto";

import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { testDatabaseUrl } from "./database-url";
import { actorOf, seedThing } from "./actors";
import { dropOrg, seedOrg, type SeededOrg } from "./seed";

/**
 * The platform operator may do what counts for all customers, and that opens
 * nobody's things (need N13): on real rows, a private note is not there for
 * him, in a customer's organisation and in his own.
 */
const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;

const { db } = await import("@/lib/db");
const { isPlatformOperator } = await import("@/lib/platform/operator");
const notes = await import("@/server/services/notes");

describe.skipIf(!url)("the platform operator and the things of others", () => {
  const client = new Client({ connectionString: url });
  const owner = randomUUID();
  let home: SeededOrg;
  let customer: SeededOrg;

  beforeAll(async () => {
    await client.connect();
    home = await seedOrg(client);
    customer = await seedOrg(client);
    vi.stubEnv("PLATFORM_OPERATOR_ORGANISATION_IDS", home.id);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    for (const org of [home, customer]) {
      await client.query(`DELETE FROM notes WHERE "organisationId" = $1`, [
        org.id,
      ]);
      await dropOrg(client, org);
    }
    await client.end();
    await db.$disconnect();
  });

  it("sees no private note, neither a customer's nor a colleague's", async () => {
    const operator = await actorOf(home.id, {
      userId: randomUUID(),
      admin: true,
    });
    expect(isPlatformOperator(operator)).toBe(true);

    for (const org of [customer, home]) {
      const id = await seedThing(client, org, { ownerUserId: owner });
      // It is there: its owner reads it.
      const own = await actorOf(org.id, { userId: owner });
      expect(await notes.getNote(own, id)).toMatchObject({ id });

      const missing = { code: "not_found", message: "Not found." };
      await expect(notes.getNote(operator, id)).rejects.toMatchObject(missing);
      await expect(
        notes.updateNote(operator, id, { title: "x" }),
      ).rejects.toMatchObject(missing);
      await expect(notes.deleteNote(operator, id)).rejects.toMatchObject(
        missing,
      );
    }
    expect(await notes.listNotes(operator)).toEqual([]);
    expect(await notes.countVisibleNotes(operator)).toBe(0);
  });
});
