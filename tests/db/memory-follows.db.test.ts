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

vi.mock("server-only", () => ({}));

import { testDatabaseUrl } from "./database-url";
import { actorOf, companyKeyActor, seedThing } from "./actors";
import { dropOrg, seedOrg, type SeededOrg } from "./seed";

/**
 * The Brain follows the list: whatever hides a thing, narrows its list, hands
 * it over or erases it makes the Lab forget what it wrote there, after the
 * commit. The Brain being away never undoes or blocks the change. The Brain
 * client and the token helper are real, the network is a fake `fetch`.
 */
const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;

const { db } = await import("@/lib/db");
const { __setAuditWriterForTests } = await import("@/lib/audit");
const { resetBrainClientForTests } = await import("@/lib/platform/memory");
const { withAccessTx } = await import("@/lib/access/executor");
const { afterCommit } = await import("@/lib/access/after-commit");
const { writeThing } = await import("@/lib/access/write");
const { closeWrites, openWrites } = await import("@/lib/access/maintenance");
const { deletePerson } =
  await import("@/server/services/platform-delete-member");
const { deleteNote, expireNotes, updateNote } =
  await import("@/server/services/notes");

describe.skipIf(!url)("The Brain and the access lists", () => {
  const client = new Client({ connectionString: url });
  const [anna, ben] = [randomUUID(), randomUUID()];
  let org: SeededOrg;
  let order: string[];
  let forgets: string[];
  let brainUp: boolean;
  let onForget: () => Promise<void>;
  let restoreAudit: () => void;

  beforeAll(async () => {
    await client.connect();
    org = await seedOrg(client);
  });
  beforeEach(() => {
    resetBrainClientForTests();
    order = [];
    forgets = [];
    brainUp = true;
    onForget = async () => undefined;
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.stubEnv("BRAIN_API_URL", "https://brain-api.test");
    vi.stubEnv("PLATFORM_API_URL", "https://platform.test");
    vi.stubEnv("PLATFORM_API_KEY", "lab-service-key");
    vi.stubEnv("EXPIRE_NOTES_MAX_SHARE", "1");
    restoreAudit = __setAuditWriterForTests(async () => true);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input) === "https://platform.test/api/on-behalf/token") {
          return Response.json({
            success: true,
            data: {
              token: "obo",
              expiresAt: new Date(Date.now() + 300_000).toISOString(),
            },
          });
        }
        if (String(input) !== "https://brain-api.test/api/memory/forget")
          return Response.json({ success: false }, { status: 404 });
        const { source, sourceRef } = JSON.parse(String(init?.body)) as {
          source: string;
          sourceRef: string;
        };
        forgets.push(`${source} ${sourceRef}`);
        order.push("forget");
        await onForget();
        return brainUp
          ? Response.json({ success: true, data: { deleted: 1 } })
          : Response.json(
              { success: false, error: { code: "DOWN", message: "down" } },
              { status: 503 },
            );
      }),
    );
  });
  afterEach(() => {
    restoreAudit();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await dropOrg(client, org);
    await client.end();
    await db.$disconnect();
  });

  it("forgets a note that goes to the trash, once, although two rules ask for it", async () => {
    const id = await seedThing(client, org, { ownerUserId: anna });
    await deleteNote(await actorOf(org.id, { userId: anna }), id);
    expect(forgets).toEqual([`examplelab note:${id}`]);
  });

  it("forgets it with its sections when the list narrows, and not when only the text changes", async () => {
    const id = await seedThing(client, org, {
      ownerUserId: anna,
      entries: [[`user:${ben}`, "see"]],
    });
    const part = await seedThing(client, org, { noteId: id });
    const owner = await actorOf(org.id, { userId: anna });
    await updateNote(owner, id, { title: "Only the text" });
    expect(forgets).toEqual([]);
    const { accessVersion } = await db.note.findUniqueOrThrow({
      where: { id },
    });
    await withAccessTx((sql) =>
      writeThing(sql, {
        ref: { type: "note", id, organisationId: org.id },
        caller: owner.caller,
        op: "patch",
        patch: { expectedVersion: accessVersion, remove: [`user:${ben}`] },
        checked: new Map(),
      }),
    );
    expect([...forgets].sort()).toEqual(
      [`examplelab note:${id}`, `examplelab note_section:${part}`].sort(),
    );
  });

  it("keeps the change when The Brain is down, and logs ids only", async () => {
    brainUp = false;
    const id = await seedThing(client, org, {
      ownerUserId: anna,
      title: "Secret title",
    });
    expect(
      await deleteNote(await actorOf(org.id, { userId: anna }), id),
    ).toEqual({ id, deleted: true });
    const lines = vi
      .mocked(console.error)
      .mock.calls.map((call) => String(call[0]));
    expect(lines).toContain(
      `[memory] forget failed source=examplelab organisation=${org.id} ref=note:${id} code=UNREACHABLE`,
    );
    expect(lines.join()).not.toContain("Secret");
  });

  it("sends nothing when The Brain is not configured", async () => {
    vi.stubEnv("BRAIN_API_URL", "");
    await deleteNote(
      await actorOf(org.id, { userId: anna }),
      await seedThing(client, org, { ownerUserId: anna }),
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it("forgets every erased note with its sections, and nothing in a dry run", async () => {
    const id = await seedThing(client, org, {
      managedBy: org.place,
      createdAt: new Date(Date.now() - 400 * 86_400_000),
    });
    const part = await seedThing(client, org, { noteId: id });
    await expireNotes(companyKeyActor(org.id), {
      olderThanDays: 365,
      dryRun: true,
    });
    expect(forgets).toEqual([]);
    await expireNotes(companyKeyActor(org.id), {
      olderThanDays: 365,
      dryRun: false,
    });
    expect([...forgets].sort()).toEqual(
      [`examplelab note:${id}`, `examplelab note_section:${part}`].sort(),
    );
  });

  describe("a person is erased", () => {
    /** Somebody of his own per test: what the other tests left belongs to nobody here. */
    let carl: string;
    beforeEach(async () => {
      carl = randomUUID();
      // The tests above leave marks on purpose, for example while The Brain is down.
      await db.brainMark.deleteMany({ where: { organisationId: org.id } });
    });
    const eraseCarl = () => deletePerson(org.id, carl, ben, randomUUID());

    it("who owned a private section in a colleague's note: its address is forgotten, and nothing of the note", async () => {
      const note = await seedThing(client, org, { ownerUserId: ben });
      const part = await seedThing(client, org, {
        noteId: note,
        ownerUserId: carl,
      });
      const answer = await eraseCarl();
      expect(answer.ok).toBe(true);
      expect(await db.noteSection.count({ where: { id: part } })).toBe(0);
      expect(new Set(forgets)).toEqual(
        new Set([`examplelab note_section:${part}`]),
      );
      expect(answer.items).toContainEqual(
        expect.objectContaining({
          store: "brain",
          target: "memory note_section:* (private note_sections)",
          outcome: "success",
        }),
      );
      // The marks of the same transaction are worked off by the deletion itself.
      expect(
        await db.brainMark.count({ where: { organisationId: org.id } }),
      ).toBe(0);
    });

    it("with a note and a section in it: both addresses, before a row is gone", async () => {
      const note = await seedThing(client, org, { ownerUserId: carl });
      const part = await seedThing(client, org, { noteId: note });
      onForget = async () => {
        onForget = async () => undefined;
        expect(await db.note.count({ where: { id: note } })).toBe(1);
      };
      expect((await eraseCarl()).ok).toBe(true);
      expect(new Set(forgets)).toEqual(
        new Set([`examplelab note:${note}`, `examplelab note_section:${part}`]),
      );
    });

    it("The Brain is down: not one row is touched, and the platform hears it", async () => {
      brainUp = false;
      const note = await seedThing(client, org, { ownerUserId: carl });
      expect((await eraseCarl()).ok).toBe(false);
      expect(await db.note.count({ where: { id: note } })).toBe(1);
      brainUp = true;
      expect((await eraseCarl()).ok).toBe(true);
      expect(await db.note.count({ where: { id: note } })).toBe(0);
    });

    it("The Brain fails after the commit: the erasure stands and the mark waits for the night", async () => {
      const note = await seedThing(client, org, { ownerUserId: carl });
      onForget = async () => {
        brainUp = (await db.note.count({ where: { id: note } })) === 1;
      };
      expect((await eraseCarl()).ok).toBe(true);
      expect(
        await db.brainMark.findMany({
          where: { organisationId: org.id },
          select: { objectId: true, sourceRefs: true },
        }),
      ).toEqual([{ objectId: note, sourceRefs: [`note:${note}`] }]);
      await db.brainMark.deleteMany({ where: { organisationId: org.id } });
    });

    it("the writes close during the step before the transaction: nothing is erased", async () => {
      const note = await seedThing(client, org, { ownerUserId: carl });
      onForget = async () =>
        closeWrites(org.id, { wait: async () => undefined });
      const answer = await eraseCarl();
      expect(answer).toMatchObject({
        ok: false,
        items: [{ outcome: "failed", detail: expect.stringMatching(/paused/) }],
      });
      expect(await db.note.count({ where: { id: note } })).toBe(1);
      onForget = async () => undefined;
      await openWrites(org.id);
      expect((await eraseCarl()).ok).toBe(true);
    });
  });

  it("runs what waits for the commit after it, and never after a rollback", async () => {
    const seen: string[] = [];
    await withAccessTx(async (sql) => {
      expect(
        afterCommit(sql, "a", async () => {
          seen.push("after");
        }),
      ).toBe(true);
      expect(
        afterCommit(sql, "b", async () => {
          throw new Error("lost");
        }),
      ).toBe(true);
      expect(
        afterCommit(sql, "c", async () => {
          seen.push("still runs");
        }),
      ).toBe(true);
      seen.push("inside");
    });
    expect(seen).toEqual(["inside", "after", "still runs"]);
    await expect(
      withAccessTx(async (sql) => {
        afterCommit(sql, "a", async () => {
          seen.push("never");
        });
        throw new Error("rolled back");
      }),
    ).rejects.toThrow("rolled back");
    expect(seen).toHaveLength(3);
  });
});
