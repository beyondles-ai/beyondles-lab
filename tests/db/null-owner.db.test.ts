import { randomUUID } from "node:crypto";

import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { testDatabaseUrl } from "./database-url";
import { dropOrg, seedNote, seedOrg, type SeededOrg } from "./seed";

/**
 * A note may have no owner. The platform's own calls (export, hand-over,
 * deletion of a person) take it as it is, and nobody gets it by accident. Who
 * sees such a note is proven in `notes.db.test.ts`.
 */
const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;

const { db } = await import("@/lib/db");
const { exportOrganisation } =
  await import("@/server/services/platform-export");
const { reassignOwner } = await import("@/server/services/platform-reassign");
const { deletePerson } =
  await import("@/server/services/platform-delete-member");
const { closeWrites, openWrites } = await import("@/lib/access/maintenance");

describe.skipIf(!url)("notes without an owner", () => {
  const client = new Client({ connectionString: url });
  const person = randomUUID();
  const successor = randomUUID();
  let org: SeededOrg;
  let ofTheLab: string;
  let ofNobody: string;

  beforeAll(async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    await client.connect();
    org = await seedOrg(client);
    ofTheLab = await seedNote(client, org, {
      managedBy: org.place,
      title: "Of a machine",
    });
    ofNobody = await seedNote(client, org, { title: "Of nobody" });
  });
  afterAll(async () => {
    await dropOrg(client, org);
    await client.end();
    await db.$disconnect();
  });

  it("are exported, and stay where they are when a person leaves", async () => {
    const { entities } = await exportOrganisation(org.id);
    expect(entities.notes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: ofNobody, ownerUserId: null }),
      ]),
    );
    expect((await reassignOwner(org.id, person, successor)).reassigned).toEqual(
      { note: 0, note_section: 0 },
    );
    expect(
      (await deletePerson(org.id, person, successor, randomUUID())).ok,
    ).toBe(true);
    const { rows } = await client.query(
      `SELECT "ownerUserId" AS owner FROM notes WHERE id = ANY($1)`,
      [[ofTheLab, ofNobody]],
    );
    expect(rows).toEqual([{ owner: null }, { owner: null }]);
  });

  it("are handed over by nobody while the writes are closed", async () => {
    await closeWrites(org.id, { wait: async () => {} });
    await expect(
      reassignOwner(org.id, person, successor),
    ).rejects.toMatchObject({ code: "maintenance" });
    await openWrites(org.id);
  });
});
