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

import type { BrainEntry, BrainFollower } from "@/lib/access/brain-marks";
import type { SqlExecutor } from "@/lib/platform-client/core/access-list";

import { actorOf, seedThing } from "./actors";
import { testDatabaseUrl } from "./database-url";
import { migrationSql, schemaBefore } from "./own-schema";
import { dropOrg, seedOrg, type SeededOrg } from "./seed";

/**
 * What a mark says to The Brain (Dev #453, contract 24z.23, 24z.26, 24z.28 h):
 * why something is taken out, how a circle gets smaller, and what each answer
 * ends. The Brain is a small store behind a fake `fetch`; the client, the hooks,
 * the rule and the database are real.
 */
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

const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;

const { db } = await import("@/lib/db");
const { __setAuditWriterForTests } = await import("@/lib/audit");
const { withAccessTx } = await import("@/lib/access/executor");
const { writeThing } = await import("@/lib/access/write");
const { markForBrain, markThing } = await import("@/lib/access/brain-marks");
const { brainFollowJob, followMarks } =
  await import("@/lib/access/brain-follow");
const { resetBrainClientForTests } = await import("@/lib/platform/memory");
const { fromPg } = await import("@/lib/platform-client/core/access-list");
const { deleteNote } = await import("@/server/services/notes");

type Followers = Record<string, BrainFollower>;
const followers = lab.followers as Followers;

interface Request {
  path: "forget" | "remember";
  organisationId: string;
  body: Record<string, unknown> & { sourceRef: string };
}

describe.skipIf(!url)("what a mark says to The Brain", () => {
  const client = new Client({ connectionString: url });
  const sql = fromPg(client);
  const anna = randomUUID();
  let org: SeededOrg;
  let restoreAudit: () => void;
  let requests: Request[];
  /** The answer to a request; `null` = it works. */
  let onRequest: (request: Request) => Response | null;

  const answer = (data: unknown) => Response.json({ success: true, data });
  const refused = (status: number, code: string, retryAfter?: number) =>
    Response.json(
      { success: false, error: { code, message: "no" } },
      {
        status,
        headers:
          retryAfter === undefined ? {} : { "Retry-After": String(retryAfter) },
      },
    );
  const stored = (more: Record<string, unknown> = {}) =>
    answer({
      id: "1",
      brainId: "b",
      brainKind: "personal",
      status: "created",
      reviewState: "confirmed",
      ...more,
    });
  const on =
    (path: Request["path"], response: () => Response) => (request: Request) =>
      request.path === path ? response() : null;

  const markRow = async (id: string, orgId = org.id) =>
    (
      await client.query(
        `SELECT forget_reason, narrow_state, parked_reason, attempts, next_try_at > now() AS later,
                -- float8: a kept mark waits until year 9999, too long for int4
                round(extract(epoch FROM next_try_at - now()))::float8 AS wait
           FROM brain_marks WHERE organisation_id = $1 AND object_id = $2`,
        [orgId, id],
      )
    ).rows[0] as
      | {
          forget_reason: string;
          narrow_state: string | null;
          parked_reason: string | null;
          attempts: number;
          later: boolean;
          wait: number;
        }
      | undefined;
  const ref = (id: string, type = "note", orgId = org.id) => ({
    type,
    id,
    organisationId: orgId,
  });
  const mine = (title = "Text", orgId = org) =>
    seedThing(client, orgId, { ownerUserId: anna, title });
  const run = (options: Parameters<typeof followMarks>[0] = {}) =>
    followMarks({ organisationId: org.id, ...options });
  const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000);
  const sent = (path: Request["path"]) =>
    requests.filter((one) => one.path === path).map((one) => one.body);
  const reasons = (address: string) =>
    sent("forget")
      .filter((body) => body.sourceRef === address)
      .map((body) => body.reason);
  const lines = () =>
    vi.mocked(console.error).mock.calls.map((call) => String(call[0]));

  const textOf =
    (table: "notes" | "note_sections", type: string) =>
    async (
      tx: SqlExecutor,
      { ref: one }: { ref: { id: string } },
    ): Promise<BrainEntry[]> => {
      const [row] = await tx.query<{ title: string }>(
        `SELECT title FROM ${table} WHERE id = $1`,
        [one.id],
      );
      return [
        { sourceRef: `${type}:${one.id}`, kind: "fact", content: row.title },
      ];
    };
  /** A follower that writes the title of a note. */
  const writes = () => {
    followers.note.entriesOf = textOf("notes", "note");
    followers.note_section.entriesOf = textOf("note_sections", "note_section");
  };

  beforeAll(async () => {
    await client.connect();
    org = await seedOrg(client);
  });
  beforeEach(async () => {
    await client.query(`DELETE FROM brain_marks`);
    resetBrainClientForTests();
    requests = [];
    onRequest = () => null;
    for (const type of Object.keys(followers)) delete followers[type];
    Object.assign(followers, {
      note: {
        addressesOf: async (_sql, { id }) => [`note:${id}`],
        alsoMark: async (tx, { id, organisationId }) =>
          (
            await tx.query<{ id: string }>(
              `SELECT id FROM note_sections WHERE "noteId" = $1`,
              [id],
            )
          ).map((section) => ({
            type: "note_section",
            id: section.id,
            organisationId,
          })),
      },
      note_section: {
        addressesOf: async (_sql, { id }) => [`note_section:${id}`],
      },
    } satisfies Followers);
    vi.stubEnv("BRAIN_API_URL", "https://brain-api.test");
    vi.stubEnv("PLATFORM_API_URL", "https://platform.test");
    vi.stubEnv("PLATFORM_API_KEY", "lab-service-key");
    restoreAudit = __setAuditWriterForTests(async () => true);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const address = String(input);
        if (address.endsWith("/api/on-behalf/token")) {
          const asked = JSON.parse(String(init?.body)) as {
            organisationId: string;
          };
          return Response.json({
            success: true,
            data: {
              token: `obo ${asked.organisationId}`,
              expiresAt: new Date(Date.now() + 300_000).toISOString(),
            },
          });
        }
        const request = {
          path: address.replace("https://brain-api.test/api/memory/", ""),
          organisationId: String(
            new Headers(init?.headers).get("authorization"),
          ).replace("Bearer obo ", ""),
          body: JSON.parse(String(init?.body)),
        } as Request;
        requests.push(request);
        return (
          onRequest(request) ??
          (request.path === "forget" ? answer({ deleted: 1 }) : stored())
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
    await client.query(`DELETE FROM brain_marks WHERE organisation_id = $1`, [
      org.id,
    ]);
    await dropOrg(client, org);
    await client.end();
    await db.$disconnect();
  });

  describe("the column", () => {
    const OLD_INSERT = `INSERT INTO brain_marks AS m (organisation_id, object_type, object_id, source_refs)
     VALUES (lower($1), $2, $3, $4::text[])
     ON CONFLICT (organisation_id, object_type, object_id) DO UPDATE
        SET source_refs = ARRAY(SELECT DISTINCT unnest(m.source_refs || EXCLUDED.source_refs) ORDER BY 1),
            generation = m.generation + 1,
            attempts = 0,
            next_try_at = now(),
            parked_reason = NULL
     RETURNING 1`;

    it("a mark of before the migration is worked on, and the migration may be applied again", async () => {
      const { client: before, close } = await schemaBefore(
        url as string,
        "0008_brain_mark_reason",
      );
      try {
        await before.query(OLD_INSERT, ["a", "note", "1", ["note:1"]]);
        await before.query(migrationSql("0008_brain_mark_reason"));
        await before.query(migrationSql("0008_brain_mark_reason"));
        const { rows } = await before.query(
          `SELECT forget_reason, narrow_state FROM brain_marks`,
        );
        expect(rows).toEqual([
          { forget_reason: "source_forbids", narrow_state: null },
        ]);
      } finally {
        await close();
      }
    });

    it("the code of before can still write a mark, and it is worked on", async () => {
      const id = await mine();
      await client.query(OLD_INSERT, [org.id, "note", id, [`note:${id}`]]);
      expect((await run()).done).toBe(1);
      expect(reasons(`note:${id}`)).toEqual(["source_forbids"]);
    });
  });

  describe("why it forgets", () => {
    it("the runner sends the word of the mark", async () => {
      const id = await mine();
      await markForBrain(sql, ref(id), [`note:${id}`], {
        reason: "person_request",
      });
      expect((await markRow(id))?.forget_reason).toBe("person_request");
      await run();
      expect(reasons(`note:${id}`)).toEqual(["person_request"]);
    });

    it.each([
      ["the exact one first", ["customer_leaves", undefined]],
      ["the plain one first", [undefined, "customer_leaves"]],
    ] as const)(
      "a second mark with a plain word does not hide the first: %s",
      async (_name, order) => {
        const id = await mine();
        for (const reason of order)
          await markForBrain(sql, ref(id), [`note:${id}`], { reason });
        await run();
        expect(reasons(`note:${id}`)).toEqual(["customer_leaves"]);
      },
    );

    it("markThing carries the word to everything it marks", async () => {
      const id = await mine();
      const part = await seedThing(client, org, { noteId: id });
      await markThing(sql, followers, ref(id), { reason: "customer_leaves" });
      await run();
      expect(reasons(`note:${id}`)).toEqual(["customer_leaves"]);
      expect(reasons(`note_section:${part}`)).toEqual(["customer_leaves"]);
    });

    it("a word the runner does not know is sent as source_forbids", async () => {
      const id = await mine();
      await markForBrain(sql, ref(id), [`note:${id}`]);
      await client.query(
        `UPDATE brain_marks SET forget_reason = 'retention' WHERE object_id = $1`,
        [id],
      );
      await run();
      expect(reasons(`note:${id}`)).toEqual(["source_forbids"]);
    });

    it("attack: a thing that stays is never called leaver_private", async () => {
      const id = await mine();
      await markForBrain(sql, ref(id), [`note:${id}`], {
        reason: "leaver_private",
      });
      await run();
      expect(reasons(`note:${id}`)).toEqual(["source_forbids"]);

      await markForBrain(sql, ref(randomUUID()), ["note:gone"], {
        reason: "leaver_private",
      });
      await run();
      expect(reasons("note:gone")).toEqual(["leaver_private"]);
    });
  });

  describe("a person who deletes", () => {
    const trash = async (id: string) =>
      deleteNote(await actorOf(org.id, { userId: anna }), id);
    const purge = async (id: string) => {
      const owner = await actorOf(org.id, { userId: anna });
      const { accessVersion } = await db.note.findUniqueOrThrow({
        where: { id },
      });
      await withAccessTx((tx) =>
        writeThing(tx, {
          ref: ref(id),
          caller: owner.caller,
          op: "purge",
          expectedVersion: accessVersion,
        } as never),
      );
    };

    const forgetsOf = (address: string) =>
      sent("forget").filter((body) => body.sourceRef === address);
    /** What The Brain answers to a person who may not change the entry: only his access ends. */
    const onlyHisAccess = () =>
      answer({ deleted: 0, kept: 1, warnings: ["NOT_ALLOWED_TO_DELETE"] });

    it("trash sends owner_deleted with who did it, for the thing he clicked alone", async () => {
      const id = await mine();
      const part = await seedThing(client, org, { noteId: id });
      await trash(id);
      expect(forgetsOf(`note:${id}`)).toEqual([
        expect.objectContaining({
          reason: "owner_deleted",
          decidedByUserId: anna,
        }),
      ]);
      // What goes with it is a cascade: nobody decided about it (24z.23 d).
      expect(reasons(`note_section:${part}`)).toEqual(["source_forbids"]);
      expect(forgetsOf(`note_section:${part}`)[0]).not.toHaveProperty(
        "decidedByUserId",
      );
      expect(await markRow(id)).toBeUndefined();
    });

    it("attack: a section of another owner goes with the note without the clicker's name", async () => {
      const id = await mine();
      const part = await seedThing(client, org, {
        noteId: id,
        ownerUserId: randomUUID(),
      });
      await trash(id);
      expect(reasons(`note_section:${part}`)).toEqual(["source_forbids"]);
      expect(forgetsOf(`note_section:${part}`)[0]).not.toHaveProperty(
        "decidedByUserId",
      );
    });

    it("attack: something made from the thing is not done when The Brain kept it", async () => {
      followers.note.alsoMark = async (_tx, { id, organisationId }) => [
        { type: "digest", id, organisationId },
      ];
      followers.digest = {
        addressesOf: async (_tx, { id }) => [`digest:${id}`],
      };
      const id = await mine();
      onRequest = ({ path, body }) =>
        path === "forget" && body.sourceRef === `digest:${id}`
          ? onlyHisAccess()
          : null;
      await trash(id);
      expect(reasons(`digest:${id}`)).toEqual(["source_forbids"]);
      expect(await markRow(id)).toMatchObject({ parked_reason: "KEPT" });
    });

    it("attack: purged for good and kept by The Brain, it is asked again without the person", async () => {
      const id = await mine();
      await trash(id);
      requests = [];
      onRequest = ({ path, body }) =>
        path === "forget" && body.reason === "owner_deleted"
          ? onlyHisAccess()
          : null;
      await purge(id);
      expect(reasons(`note:${id}`)).toEqual([
        "owner_deleted",
        "source_forbids",
      ]);
      expect(await markRow(id)).toBeUndefined();
    });

    it("attack: purged and kept both times, the mark stays", async () => {
      const id = await mine();
      await trash(id);
      onRequest = on("forget", onlyHisAccess);
      await purge(id);
      expect(await markRow(id)).toMatchObject({ parked_reason: "KEPT" });
    });

    it("attack: a circle that waited to get smaller is not lost by the trash", async () => {
      const id = await mine();
      // A share was taken away and the runner has not worked yet; then the owner trashes it.
      await markForBrain(sql, ref(id), [`note:${id}`]);
      onRequest = on("forget", onlyHisAccess);
      await trash(id);
      expect(reasons(`note:${id}`)).toEqual(["source_forbids"]);
      expect(await markRow(id)).toMatchObject({ parked_reason: "KEPT" });
    });

    it("kept is an answer to owner_deleted: not done, never asked again", async () => {
      const id = await mine();
      onRequest = on("forget", () =>
        answer({
          deleted: 0,
          kept: 1,
          warnings: ["NOT_ALLOWED_TO_DELETE"],
        }),
      );
      await trash(id);
      expect(await markRow(id)).toMatchObject({
        parked_reason: "NOT_ALLOWED_TO_DELETE",
      });
      const { brainMarkStates } = await import("@/lib/access/brain-marks");
      const states = await brainMarkStates(sql, org.id, "note", [id]);
      expect(states.get(id)).toMatchObject({ state: "kept" });
      requests = [];
      expect(await run({ now: inHours(48) })).toMatchObject({
        parked: 0,
        kept: 1,
      });
      expect(sent("forget")).toEqual([]);
    });

    it.each([
      ["released", { deleted: 0, kept: 0, released: 1 }, "RELEASED"],
      ["kept without a warning", { deleted: 0, kept: 1 }, "KEPT"],
    ])(
      "%s is not done: the owner's name tries next, then the mark is parked for good",
      async (_name, data, code) => {
        const id = await mine();
        onRequest = on("forget", () => answer(data));
        await trash(id);
        expect(await markRow(id)).toMatchObject({
          parked_reason: "OWNER_NEXT",
        });
        requests = [];
        expect(await run({ now: inHours(2) })).toMatchObject({
          waiting: 0,
          parked: 1,
          unsettled: 1,
        });
        expect(sent("forget")).toEqual([
          expect.objectContaining({
            reason: "owner_deleted",
            decidedByUserId: anna,
          }),
        ]);
        expect(await markRow(id)).toMatchObject({ parked_reason: code });
        requests = [];
        expect(await run({ now: inHours(24 * 30) })).toMatchObject({
          parked: 1,
        });
        expect(sent("forget")).toEqual([]);
      },
    );

    it("no click, no person: the lock or trash of a job sends source_forbids", async () => {
      const id = await mine();
      const { memoryHooks } = await import("@/lib/access/hooks");
      await client.query(
        `UPDATE notes SET "deletedAt" = now(), "deletedBy" = $2 WHERE id = $1`,
        [id, anna],
      );
      await withAccessTx((tx) => memoryHooks.onHidden!(tx, ref(id), null));
      expect(reasons(`note:${id}`)).toEqual(["source_forbids"]);
      expect(sent("forget")[0]).not.toHaveProperty("decidedByUserId");
    });

    it("asked again the next night it still names who put it into the trash", async () => {
      const id = await mine();
      onRequest = () => refused(503, "DOWN");
      await trash(id);
      onRequest = () => null;
      requests = [];
      await run({ now: inHours(2) });
      expect(sent("forget")).toEqual([
        expect.objectContaining({
          reason: "owner_deleted",
          decidedByUserId: anna,
        }),
      ]);
    });

    it("back out of the trash, what is left over is no deletion of a person", async () => {
      const id = await mine();
      await markForBrain(sql, ref(id), [`note:${id}`, `note:${id}#old`], {
        reason: "owner_deleted",
      });
      await run();
      expect(reasons(`note:${id}#old`)).toEqual(["source_forbids"]);
    });

    it("purge by a person names him, although the row is gone when the request leaves", async () => {
      const id = await mine();
      await trash(id);
      requests = [];
      await purge(id);
      expect(await db.note.count({ where: { id } })).toBe(0);
      expect(sent("forget")).toEqual([
        expect.objectContaining({
          sourceRef: `note:${id}`,
          reason: "owner_deleted",
          decidedByUserId: anna,
        }),
        // Gone for good: the source is named as gone too, and nobody decides that.
        expect.objectContaining({
          sourceRef: `note:${id}`,
          reason: "source_forbids",
        }),
      ]);
      expect(sent("forget")[1]).not.toHaveProperty("decidedByUserId");
    });

    it("attack: no person is kept in the mark", async () => {
      const id = await mine();
      onRequest = () => refused(503, "DOWN");
      await trash(id);
      const { rows } = await client.query(
        `SELECT * FROM brain_marks WHERE object_id = $1`,
        [id],
      );
      expect(rows).toHaveLength(1);
      expect(JSON.stringify(rows)).not.toContain(anna);
    });
  });

  describe("a circle that gets smaller", () => {
    it("is no deletion: one forget without a reason, then the whole new circle", async () => {
      writes();
      const id = await mine("Open");
      await markThing(sql, followers, ref(id));
      await run();
      expect(requests.map((one) => one.path)).toEqual(["forget", "remember"]);
      expect(sent("forget")[0]).not.toHaveProperty("reason");
      expect(sent("remember")[0]).toMatchObject({
        sourceRef: `note:${id}`,
        readersMode: "replace",
        object: { visibility: "private", ownerUserId: anna },
      });
    });

    it("kept on that first call is no error", async () => {
      writes();
      const id = await mine();
      onRequest = on("forget", () => answer({ deleted: 0, kept: 1 }));
      await markThing(sql, followers, ref(id));
      expect((await run()).done).toBe(1);
      expect(sent("remember")).toHaveLength(1);
    });

    it("an address that is written no more is a deletion and names its reason", async () => {
      writes();
      const id = await mine();
      await markForBrain(sql, ref(id), [`note:${id}`, `note:${id}#gone`]);
      await run();
      expect(reasons(`note:${id}#gone`)).toEqual(["source_forbids"]);
      expect(reasons(`note:${id}`)).toEqual([undefined]);
    });

    it("two entries under one address: taken away once, both written", async () => {
      const id = await mine();
      followers.note.entriesOf = async () => [
        { sourceRef: `note:${id}`, kind: "fact", content: "one" },
        { sourceRef: `note:${id}`, kind: "decision", content: "two" },
      ];
      await markForBrain(sql, ref(id), [`note:${id}`]);
      await run();
      expect(requests.map((one) => one.path)).toEqual([
        "forget",
        "remember",
        "remember",
      ]);
    });

    it("attack: an entry that cannot be sent still takes the old one away", async () => {
      const id = await mine();
      followers.note.entriesOf = async () => [
        { sourceRef: `note:${id}`, kind: "fact", content: "x".repeat(50_001) },
      ];
      await markForBrain(sql, ref(id), [`note:${id}`]);
      expect(await run()).toMatchObject({ done: 0, parked: 1 });
      expect(reasons(`note:${id}`)).toEqual(["source_forbids"]);
      expect(sent("remember")).toEqual([]);
    });

    it("mode add behaves as before: forget with the word, then a write without a mode", async () => {
      writes();
      followers.note.addsReadersBecause = "Two circles on purpose.";
      const id = await mine();
      await markThing(sql, followers, ref(id));
      await run();
      expect(reasons(`note:${id}`)).toEqual(["source_forbids"]);
      expect(sent("remember")[0]).not.toHaveProperty("readersMode");
    });
  });

  describe("what an answer ends", () => {
    const marked = async (title = "Text") => {
      const id = await mine(title);
      await markThing(sql, followers, ref(id));
      return id;
    };

    it.each([
      ["kept", { deleted: 1, kept: 1 }],
      ["a warning nobody knows", { deleted: 1, warnings: ["SOMETHING_NEW"] }],
      ["no occasion", { deleted: 0, kept: 2, warnings: ["KEPT_NO_OCCASION"] }],
    ])(
      "a deletion answered with %s is parked and nothing is written",
      async (_name, data) => {
        writes();
        const id = await mine();
        await markForBrain(sql, ref(id), [`note:${id}`, `note:${id}#gone`]);
        onRequest = ({ path, body }) =>
          path === "forget" && body.sourceRef === `note:${id}#gone`
            ? answer(data)
            : null;
        expect(await run()).toMatchObject({ done: 0, parked: 1 });
        expect(sent("remember")).toEqual([]);
        expect(await markRow(id)).toMatchObject({ parked_reason: "KEPT" });
      },
    );

    it("waiting for the platform is asked again after an hour", async () => {
      const id = await marked();
      onRequest = on("forget", () =>
        answer({ deleted: 0, kept: 1, warnings: ["WAITING_FOR_PLATFORM"] }),
      );
      expect(await run()).toMatchObject({ done: 0, waiting: 1, parked: 0 });
      const row = await markRow(id);
      expect(row?.wait).toBeGreaterThan(3500);
      expect(row?.wait).toBeLessThanOrEqual(3600);
      expect(lines().join()).toContain("code=WAITING_FOR_PLATFORM");
    });

    it.each([
      [404, "NOT_FOUND"],
      [409, "ONE_STORE_REQUIRED"],
      [409, "SOMETHING_ELSE"],
    ])("a %i (%s) ends neither a forget nor a write", async (status, code) => {
      writes();
      for (const path of ["forget", "remember"] as const) {
        const id = await marked();
        onRequest = on(path, () => refused(status, code));
        expect((await run()).done).toBe(0);
        expect(await markRow(id)).toBeDefined();
        await client.query(`DELETE FROM brain_marks`);
      }
    });

    it.each(["ONE_STORE_REQUIRED", "MOVED_TO_ONE_STORE", "SOMETHING_ELSE"])(
      "a 409 (%s) on a forget is held and asked again, never refused for good",
      async (code) => {
        const id = await marked();
        onRequest = () => refused(409, code);
        await run();
        expect(await markRow(id)).toMatchObject({
          parked_reason: null,
          later: true,
        });
        onRequest = () => null;
        expect((await run({ now: inHours(7) })).done).toBe(1);
      },
    );

    it.each([
      [
        "WAITING_FOR_PLATFORM",
        { deleted: 0, warnings: ["WAITING_FOR_PLATFORM"] },
      ],
      ["kept", { deleted: 0, kept: 1 }],
    ])(
      "five things answered %s do not stop the sixth, of the same company or of another",
      async (_name, data) => {
        const other = await seedOrg(client);
        try {
          const held: string[] = [];
          for (let n = 0; n < 11; n += 1) held.push(await marked(`held ${n}`));
          const sixth = await marked("sixth");
          const theirs = await mine("theirs", other);
          await markThing(sql, followers, ref(theirs, "note", other.id));
          await client.query(
            `UPDATE brain_marks SET next_try_at = now() - interval '1 hour' WHERE object_id = ANY($1)`,
            [held],
          );
          onRequest = ({ path, body }) =>
            path === "forget" &&
            held.some((id) => body.sourceRef === `note:${id}`)
              ? answer(data)
              : null;
          expect((await followMarks()).done).toBe(2);
          expect(await markRow(sixth)).toBeUndefined();
          expect(await markRow(theirs, other.id)).toBeUndefined();
        } finally {
          await dropOrg(client, other);
        }
      },
    );

    it("a reader who is not active is done without him", async () => {
      writes();
      const id = await marked();
      onRequest = on("remember", () =>
        stored({ warnings: [`READER_NOT_ACTIVE:user:${randomUUID()}`] }),
      );
      expect((await run()).done).toBe(1);
      expect(await markRow(id)).toBeUndefined();
    });

    it("a reader who is not confirmed: the same call again, until an answer without the code", async () => {
      writes();
      const id = await marked();
      onRequest = on("remember", () =>
        stored({ warnings: [`READER_NOT_CONFIRMED:user:${randomUUID()}`] }),
      );
      const night = await brainFollowJob(new Date());
      expect(night).toEqual({
        counts: { done: 0, waiting: 1, parked: 0, failed: 0 },
      });
      const row = await markRow(id);
      expect(row).toMatchObject({
        narrow_state: "readers_pending",
        parked_reason: null,
      });
      expect(row?.wait).toBeGreaterThan(890);
      expect(row?.wait).toBeLessThanOrEqual(900);
      const first = sent("remember")[0];

      requests = [];
      await run({ now: inHours(0.5) });
      expect(sent("remember")).toEqual([first]);
      expect((await markRow(id))?.wait).toBeGreaterThan(3500);

      onRequest = () => null;
      expect((await run({ now: inHours(3) })).done).toBe(1);
      expect(await markRow(id)).toBeUndefined();
    });

    it("a reader who is still not confirmed after seven days makes the night red", async () => {
      writes();
      const id = await marked();
      await client.query(`UPDATE brain_marks SET attempts = 168`);
      onRequest = on("remember", () =>
        stored({ warnings: [`READER_NOT_CONFIRMED:user:${randomUUID()}`] }),
      );
      expect(await brainFollowJob(new Date())).toMatchObject({
        complete: false,
        reason: "marks_parked",
      });
      expect((await markRow(id))?.wait).toBeLessThanOrEqual(3600);
    });

    it("an unknown code reaches the log unchanged and counts as not done", async () => {
      writes();
      const id = await marked();
      onRequest = on("remember", () =>
        stored({ warnings: [`READER_LOST:user:${randomUUID()}`] }),
      );
      expect(await run()).toMatchObject({ done: 0, failed: 1, waiting: 1 });
      expect(lines().join()).toContain("code=READER_LOST");
      expect(await markRow(id)).toBeDefined();
    });

    it.each([
      ["created", {}],
      ["a reader added", { status: "reader_added" }],
      [
        "knowledge switched off",
        {
          id: null,
          brainId: null,
          brainKind: null,
          status: "unchanged",
          noNodeBecause: "flow_off",
        },
      ],
      ["a brain nobody knows", { brainId: "somebody-elses" }],
    ])(
      "%s is a done write, whatever the brain it names",
      async (_name, more) => {
        writes();
        const id = await marked();
        onRequest = on("remember", () => stored(more));
        expect((await run()).done).toBe(1);
        expect(await markRow(id)).toBeUndefined();
      },
    );

    it.each([
      [404, "NOT_FOUND", undefined],
      [400, "VALIDATION", undefined],
      [429, "RATE_LIMITED", 30],
    ])(
      "a narrowing write answered %i is taken away and not written, held and repeated",
      async (status, code, retryAfter) => {
        writes();
        const id = await marked();
        onRequest = on("remember", () => refused(status, code, retryAfter));
        await run();
        expect(await markRow(id)).toMatchObject({
          narrow_state: "taken_away",
          later: true,
          attempts: 1,
        });
        // A failed try in between does not say that the old circle reads again.
        onRequest = () => refused(503, "DOWN");
        await run({ now: inHours(25) });
        expect((await markRow(id))?.narrow_state).toBe("taken_away");
        onRequest = () => null;
        expect((await run({ now: inHours(60) })).done).toBe(1);
      },
    );
  });
});
