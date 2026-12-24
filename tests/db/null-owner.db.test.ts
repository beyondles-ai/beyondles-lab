import { randomUUID } from "node:crypto";

import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import type { Actor } from "@/lib/actor";
import { apiKeyAccessContext, workerAccessContext, type AccessContext } from "@/lib/platform/access";

import { testDatabaseUrl } from "./database-url";
import { dropOrg, seedNote, seedOrg, type SeededOrg } from "./seed";

/**
 * The code of today on the new schema: a note may have no owner. Reading,
 * listing, exporting, handing over and deleting go on, the note keeps the
 * rights it had with the old empty string, and nobody owns it by accident.
 */
const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;

const { db } = await import("@/lib/db");
const notes = await import("@/server/services/notes");
const { exportOrganisation } = await import("@/server/services/platform-export");
const { reassignOwner } = await import("@/server/services/platform-reassign");
const { deletePerson } = await import("@/server/services/platform-delete-member");
const { closeWrites, openWrites } = await import("@/lib/access/maintenance");

describe.skipIf(!url)("notes without an owner", () => {
  const client = new Client({ connectionString: url });
  const person = randomUUID();
  const successor = randomUUID();
  let org: SeededOrg;
  let companyNote: string;
  let privateNote: string;

  const context = (userId: string, over: Partial<AccessContext> = {}): AccessContext => ({
    ...apiKeyAccessContext({ organisationId: org.id, createdByUserId: userId }),
    orgRole: "member",
    productRole: "user",
    ...over,
  });
  const machine = () => actor(workerAccessContext(org.id), "worker");
  const actor = (access: AccessContext, door: Actor["door"] = "ui"): Actor =>
    ({
      door, organisationId: org.id, access, personUserId: access.userId || null, sessionToken: null, scopes: null,
      credentialId: null, callingProduct: null, agentLevel: null,
    }) as unknown as Actor;

  beforeAll(async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    await client.connect();
    org = await seedOrg(client);
    companyNote = await seedNote(client, org, { ownerUserId: null, visibility: "ORGANISATION", title: "Of a machine" });
    privateNote = await seedNote(client, org, { ownerUserId: null, visibility: "PRIVATE", title: "Of nobody" });
  });
  afterAll(async () => {
    await dropOrg(client, org);
    await client.end();
    await db.$disconnect();
  });

  it("reads and lists a company note, and answers the empty string it always answered", async () => {
    const who = actor(context(person));
    const note = await notes.getNote(who, companyNote);
    expect(note.ownerUserId).toBe("");
    expect((await notes.listNotes(who)).map((n) => [n.id, n.ownerUserId])).toEqual([[companyNote, ""]]);
    expect(await notes.countVisibleNotes(who)).toBe(1);
  });

  it("shows a private one to nobody: not to a person, not to an admin, not to a machine without a person", async () => {
    for (const who of [
      actor(context(person)),
      actor(context(person, { orgRole: "owner", productRole: "product_admin" })),
      machine(),
    ]) {
      await expect(notes.getNote(who, privateNote)).rejects.toMatchObject({ code: "not_found", message: "Note not found." });
      expect((await notes.listNotes(who)).map((n) => n.id)).not.toContain(privateNote);
    }
  });

  it("is edited as before, and nobody is taken for its owner", async () => {
    const who = actor(context(person));
    expect((await notes.updateNote(who, companyNote, { title: "Changed" })).title).toBe("Changed");
    await expect(notes.updateNote(who, companyNote, { visibility: "private" })).rejects.toMatchObject({ code: "forbidden" });
    await expect(notes.deleteNote(who, companyNote)).rejects.toMatchObject({ code: "forbidden" });
    await expect(notes.deleteNote(machine(), companyNote)).rejects.toMatchObject({ code: "forbidden" });
  });

  it("is exported, and stays where it is when a person leaves", async () => {
    const { entities } = await exportOrganisation(org.id);
    expect(entities.notes).toEqual(expect.arrayContaining([expect.objectContaining({ id: privateNote, ownerUserId: null })]));
    expect((await reassignOwner(org.id, person, successor)).reassigned).toEqual({ note: 0, note_section: 0 });
    expect((await deletePerson(org.id, person, successor, randomUUID())).ok).toBe(true);
    const { rows } = await client.query(`SELECT "ownerUserId" AS owner FROM notes WHERE id = ANY($1)`, [[companyNote, privateNote]]);
    expect(rows).toEqual([{ owner: null }, { owner: null }]);
  });

  it("refuses every write while the writes are closed, whatever the caller may see, and reads go on", async () => {
    const who = actor(context(person));
    await closeWrites(org.id, { wait: async () => {} });
    const refused = { code: "maintenance" };
    await expect(notes.createNote(who, { title: "x", body: "", visibility: undefined })).rejects.toMatchObject(refused);
    await expect(notes.updateNote(who, companyNote, { title: "x" })).rejects.toMatchObject(refused);
    // The same answer for a note the caller must not know about.
    await expect(notes.updateNote(who, privateNote, { title: "x" })).rejects.toMatchObject(refused);
    await expect(notes.deleteNote(who, privateNote)).rejects.toMatchObject(refused);
    await expect(notes.expireNotes(machine(), { olderThanDays: 1, dryRun: false })).rejects.toMatchObject(refused);
    await expect(reassignOwner(org.id, person, successor)).rejects.toMatchObject(refused);
    expect((await notes.getNote(who, companyNote)).title).toBe("Changed");

    await openWrites(org.id);
    expect((await notes.createNote(who, { title: "Open again", body: "", visibility: undefined })).title).toBe("Open again");
  });

  it("is deleted by the worker that deletes old company notes", async () => {
    await client.query(`UPDATE notes SET "createdAt" = now() - interval '400 days' WHERE id = $1`, [companyNote]);
    vi.stubEnv("EXPIRE_NOTES_MAX_SHARE", "1");
    expect((await notes.expireNotes(machine(), { olderThanDays: 365, dryRun: false })).deleted).toBe(1);
    vi.unstubAllEnvs();
  });
});
