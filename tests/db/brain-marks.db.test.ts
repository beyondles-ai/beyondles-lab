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
 * The marks of a Lab that WRITES into The Brain (Dev #453, contract 24y.6): the
 * example notes with a follower that writes title and text, and a report that is
 * no type of the registry. The Brain is a small store behind a fake `fetch`; the
 * client, the token helper, the hooks, the rule and the database are real.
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
const { handOver } = await import("@/lib/access/hand-over");
const { closeWrites, forgetMaintenance, openWrites } =
  await import("@/lib/access/maintenance");
const marksModule = await import("@/lib/access/brain-marks");
const {
  LEASE_MS,
  REQUEST_LIMIT_MS,
  brainFollowJob,
  followMarks,
  forgetErased,
} = await import("@/lib/access/brain-follow");
const { markForBrain, markThing } = marksModule;
const { resetBrainClientForTests } = await import("@/lib/platform/memory");
const { fromPg } = await import("@/lib/platform-client/core/access-list");
const { runJob } = await import("@/server/jobs/run-job");
const { deleteNote } = await import("@/server/services/notes");
const { exportOrganisation } =
  await import("@/server/services/platform-export");
const { deleteOrganisation } =
  await import("@/server/services/platform-delete");

const LATE =
  "a write from before the erasure may still arrive at The Brain, ask again in a few minutes";

type Followers = Record<string, BrainFollower>;
const followers = lab.followers as Followers;

interface Request {
  path: "forget" | "remember";
  organisationId: string;
  body: {
    sourceRef: string;
    sourceRefPrefix?: string;
    source: string;
    content?: string;
    readersMode?: string;
    target?: unknown;
    object?: {
      visibility: string;
      ownerUserId?: string;
      collectionId?: string;
    };
  };
}

describe.skipIf(!url)("marks for The Brain", () => {
  const client = new Client({ connectionString: url });
  const sql = fromPg(client);
  const [anna, ben] = [randomUUID(), randomUUID()];
  const sales = randomUUID();
  let org: SeededOrg;
  let restoreAudit: () => void;

  /** What lies in The Brain: `<circle> <address>` to its text. */
  let store: Map<string, string>;
  let requests: Request[];
  /** Says what happens to a request. Nothing said: it works. */
  let onRequest: (
    request: Request,
    apply: () => Response,
    init?: RequestInit,
  ) => Response | Promise<Response>;

  const circleOf = (object: Request["body"]["object"]) =>
    object?.visibility === "organisation"
      ? "company"
      : object?.visibility === "collection"
        ? `team:${object.collectionId}`
        : `user:${object?.ownerUserId}`;
  const failed = (status: number, code: string) =>
    Response.json(
      { success: false, error: { code, message: "no" } },
      { status },
    );

  const written = (id: string, type = "note") =>
    [...store.entries()]
      .filter(([key]) => key.endsWith(` ${type}:${id}`))
      .map(([key, text]) => `${key.split(" ")[0]} ${text}`);
  const markOf = async (id: string, orgId = org.id) =>
    (
      await client.query(
        `SELECT source_refs, generation::int, attempts, lease_token, leased_until, parked_reason, next_try_at > now() AS later
           FROM brain_marks WHERE organisation_id = $1 AND object_id = $2`,
        [orgId, id],
      )
    ).rows[0] as Record<string, unknown> | undefined;
  const run = (
    options: Parameters<typeof followMarks>[0] = {},
  ): ReturnType<typeof followMarks> =>
    followMarks({ organisationId: org.id, ...options });
  const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000);
  const mark = (id: string, type = "note") =>
    markThing(sql, followers, { type, id, organisationId: org.id });
  const lines = () =>
    vi.mocked(console.error).mock.calls.map((call) => String(call[0]));

  /** The list of a note, changed as the dialog does it. */
  const patch = async (
    id: string,
    change: { add?: [string, string][]; remove?: string[] },
    type: "note" | "note_section" = "note",
  ) => {
    const owner = await actorOf(org.id, { userId: anna });
    const row =
      type === "note"
        ? await db.note.findUniqueOrThrow({ where: { id } })
        : await db.noteSection.findUniqueOrThrow({ where: { id } });
    return withAccessTx((tx) =>
      writeThing(tx, {
        ref: { type, id, organisationId: org.id },
        caller: owner.caller,
        op: "patch",
        patch: {
          expectedVersion: row.accessVersion,
          ...(change.add
            ? {
                set: change.add.map(([principal, level]) => ({
                  principal,
                  level: level as "see",
                })),
              }
            : {}),
          ...(change.remove ? { remove: change.remove } : {}),
        },
        checked: new Map(
          (change.add ?? []).map(([principal]) => [
            principal,
            { ok: true, label: "x" },
          ]),
        ) as never,
      }),
    );
  };

  const textOf =
    (table: "notes" | "note_sections", type: string) =>
    async (
      tx: SqlExecutor,
      { ref }: { ref: { id: string } },
    ): Promise<BrainEntry[]> => {
      const [row] = await tx.query<{ title: string }>(
        `SELECT title FROM ${table} WHERE id = $1`,
        [ref.id],
      );
      return [
        { sourceRef: `${type}:${ref.id}`, kind: "fact", content: row.title },
      ];
    };

  beforeAll(async () => {
    await client.connect();
    org = await seedOrg(client);
  });
  beforeEach(async () => {
    await client.query(`DELETE FROM brain_marks`);
    resetBrainClientForTests();
    forgetMaintenance();
    store = new Map();
    requests = [];
    onRequest = (_request, apply) => apply();
    for (const type of Object.keys(followers)) delete followers[type];
    Object.assign(followers, {
      note: {
        addressesOf: async (_sql, { id }) => [`note:${id}`],
        entriesOf: textOf("notes", "note"),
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
        entriesOf: textOf("note_sections", "note_section"),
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
        if (address === "https://platform.test/api/on-behalf/token") {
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
        const path = address.replace("https://brain-api.test/api/memory/", "");
        const request = {
          path,
          organisationId: String(
            new Headers(init?.headers).get("authorization"),
          ).replace("Bearer obo ", ""),
          body: JSON.parse(String(init?.body)),
        } as Request;
        requests.push(request);
        return onRequest(
          request,
          () => {
            const { sourceRef, sourceRefPrefix, content, object } =
              request.body;
            if (path === "forget") {
              let deleted = 0;
              for (const key of [...store.keys()])
                if (
                  sourceRefPrefix === undefined
                    ? key.endsWith(` ${sourceRef}`)
                    : key.includes(` ${sourceRefPrefix}`)
                ) {
                  store.delete(key);
                  deleted += 1;
                }
              return Response.json({ success: true, data: { deleted } });
            }
            store.set(`${circleOf(object)} ${sourceRef}`, String(content));
            return Response.json({
              success: true,
              data: {
                id: "1",
                brainId: "b",
                brainKind: "personal",
                status: "created",
                reviewState: "confirmed",
              },
            });
          },
          init,
        );
      }),
    );
  });
  afterEach(() => {
    vi.useRealTimers();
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

  describe("the table and the mark", () => {
    it("the migration may be applied again, and refuses an id in capitals", async () => {
      const { client: before, close } = await schemaBefore(
        url as string,
        "0007_brain_marks",
      );
      try {
        await before.query(migrationSql("0007_brain_marks"));
        await before.query(
          `INSERT INTO brain_marks (organisation_id, object_type, object_id) VALUES ('a', 'note', '1')`,
        );
        await before.query(migrationSql("0007_brain_marks"));
        const { rows } = await before.query(
          `SELECT generation::int, attempts, source_refs FROM brain_marks`,
        );
        expect(rows).toEqual([{ generation: 1, attempts: 0, source_refs: [] }]);
        await expect(
          before.query(
            `INSERT INTO brain_marks (organisation_id, object_type, object_id) VALUES ('A', 'note', '1')`,
          ),
        ).rejects.toThrow("brain_marks_org_lower");
      } finally {
        await close();
      }
    });

    it("joins addresses, raises the generation, lifts a park, and leaves the lease alone", async () => {
      const ref = { type: "note", id: "n1", organisationId: org.id };
      await markForBrain(sql, ref, ["note:n1", "note:n1#a"]);
      const lease = randomUUID();
      await client.query(
        `UPDATE brain_marks SET lease_token = $1, leased_until = now() + interval '1 minute', attempts = 4,
                parked_reason = 'FORBIDDEN', next_try_at = now() + interval '1 day' WHERE object_id = 'n1'`,
        [lease],
      );
      await markForBrain(
        sql,
        { ...ref, organisationId: org.id.toUpperCase() },
        ["note:n1", "note:n1#b"],
      );
      expect(await markOf("n1")).toMatchObject({
        source_refs: ["note:n1", "note:n1#a", "note:n1#b"],
        generation: 2,
        attempts: 0,
        parked_reason: null,
        later: false,
        lease_token: lease,
      });
    });

    it("a rollback leaves no mark and sends nothing", async () => {
      const id = await seedThing(client, org, { ownerUserId: anna });
      await expect(
        withAccessTx(async (tx) => {
          await markThing(tx, followers, {
            type: "note",
            id,
            organisationId: org.id,
          });
          throw new Error("rolled back");
        }),
      ).rejects.toThrow("rolled back");
      expect(await markOf(id)).toBeUndefined();
      expect(requests).toEqual([]);
    });

    it("a type nobody follows is a mistake of the Lab, not a silent gap", async () => {
      await expect(mark("x", "stranger")).rejects.toThrow("no follower");
    });
  });

  describe("the circle", () => {
    it("the owner's, then the company's, then the owner's again, never two at once", async () => {
      const id = await seedThing(client, org, {
        ownerUserId: anna,
        title: "Text",
      });
      await mark(id);
      expect(await run()).toEqual({
        done: 1,
        waiting: 0,
        parked: 0,
        failed: 0,
      });
      expect(written(id)).toEqual([`user:${anna} Text`]);
      await patch(id, { add: [[`org:${org.id}`, "see"]] });
      expect(written(id)).toEqual(["company Text"]);
      await patch(id, { remove: [`org:${org.id}`] });
      expect(written(id)).toEqual([`user:${anna} Text`]);
      expect(await markOf(id)).toBeUndefined();
    });

    it("every write names the whole circle, and the Lab can choose neither place nor writer", async () => {
      const id = await seedThing(client, org, {
        ownerUserId: anna,
        entries: [[`team:${sales}`, "see"]],
      });
      followers.note.entriesOf = async () => [
        {
          sourceRef: `note:${id}`,
          kind: "fact",
          content: "x",
          source: "otherlab",
          object: { visibility: "organisation" },
          target: { level: "company" },
        } as BrainEntry,
      ];
      await mark(id);
      await run();
      expect(requests.map(({ path }) => path)).toEqual(["forget", "remember"]);
      expect(requests[1].body).toMatchObject({
        source: "examplelab",
        readersMode: "replace",
        object: { visibility: "collection", collectionId: sales },
      });
      expect(requests[1].body.target).not.toEqual({ level: "company" });
      expect(requests[1].organisationId).toBe(org.id);

      followers.note.addsReadersBecause = "Two circles on purpose.";
      await mark(id);
      await run();
      expect(requests[3].body).not.toHaveProperty("readersMode");
    });

    it("an entry that says itself how readers are kept decides nothing: only the reason of the follower does", async () => {
      const id = await seedThing(client, org, { ownerUserId: anna });
      let says: "add" | "replace" = "add";
      followers.note.entriesOf = async () => [
        {
          sourceRef: `note:${id}`,
          kind: "fact",
          content: "x",
          readersMode: says,
        } as BrainEntry,
      ];
      await mark(id);
      await run();
      expect(requests[1].body.readersMode).toBe("replace");

      says = "replace";
      followers.note.addsReadersBecause = "Two circles on purpose.";
      await mark(id);
      await run();
      expect(requests[3].path).toBe("remember");
      expect(requests[3].body).not.toHaveProperty("readersMode");
    });

    it("trash, then restore: gone, then written again", async () => {
      const id = await seedThing(client, org, {
        ownerUserId: anna,
        title: "Back",
        entries: [[`org:${org.id}`, "see"]],
      });
      await mark(id);
      await run();
      const owner = await actorOf(org.id, { userId: anna });
      await deleteNote(owner, id);
      expect(written(id)).toEqual([]);
      const { accessVersion } = await db.note.findUniqueOrThrow({
        where: { id },
      });
      await withAccessTx((tx) =>
        writeThing(tx, {
          ref: { type: "note", id, organisationId: org.id },
          caller: owner.caller,
          op: "restore",
          expectedVersion: accessVersion,
        } as never),
      );
      expect(written(id)).toEqual(["company Back"]);
    });

    it.each(["narrowed", "put into the trash", "erased for good"])(
      "attack: a note is %s and its follower forgot to name the sections: they leave the company all the same",
      async (how) => {
        const id = await seedThing(client, org, {
          ownerUserId: anna,
          title: "Whole",
          entries: [[`org:${org.id}`, "see"]],
        });
        const part = await seedThing(client, org, {
          noteId: id,
          title: "Part",
        });
        const others = await seedThing(client, org, {
          noteId: await seedThing(client, org, { ownerUserId: anna }),
        });
        delete followers.note.alsoMark;
        await mark(part, "note_section");
        await run();
        expect(written(part, "note_section")).toEqual(["company Part"]);
        requests = [];

        if (how === "narrowed") await patch(id, { remove: [`org:${org.id}`] });
        else {
          await deleteNote(await actorOf(org.id, { userId: anna }), id);
          if (how === "erased for good") {
            store.set(`company note_section:${part}`, "Part");
            await client.query(
              `UPDATE notes SET "purgeAfter" = now() - interval '1 day' WHERE id = $1`,
              [id],
            );
            const { accessPurgeJob } =
              await import("@/server/jobs/access-purge");
            await accessPurgeJob(new Date());
            expect(await db.noteSection.count({ where: { id: part } })).toBe(0);
            await run();
          }
        }
        expect(written(part, "note_section")).toEqual(
          how === "narrowed" ? [`user:${anna} Part`] : [],
        );
        expect(requests.map(({ body }) => body.sourceRef)).not.toContain(
          `note_section:${others}`,
        );
      },
    );

    it("a contained type nobody follows is left out, and marks nothing", async () => {
      const id = await seedThing(client, org, { ownerUserId: anna });
      const part = await seedThing(client, org, { noteId: id });
      delete followers.note.alsoMark;
      delete followers.note_section;
      await mark(id);
      expect(await markOf(id)).toBeDefined();
      expect(await markOf(part)).toBeUndefined();
    });

    it("attack: a private section in a note of the company reaches its owner's brain only", async () => {
      const note = await seedThing(client, org, {
        ownerUserId: ben,
        title: "Open",
        entries: [[`org:${org.id}`, "see"]],
      });
      const secret = await seedThing(client, org, {
        noteId: note,
        ownerUserId: anna,
        title: "Secret",
      });
      const open = await seedThing(client, org, {
        noteId: note,
        title: "Part",
      });
      await mark(note);
      expect((await run()).done).toBe(3);
      expect(written(note)).toEqual(["company Open"]);
      expect(written(open, "note_section")).toEqual(["company Part"]);
      expect(written(secret, "note_section")).toEqual([`user:${anna} Secret`]);
    });

    it("attack: a note that brings the address of its section along is refused, and the job is red", async () => {
      const note = await seedThing(client, org, {
        ownerUserId: ben,
        entries: [[`org:${org.id}`, "see"]],
      });
      const secret = await seedThing(client, org, {
        noteId: note,
        ownerUserId: anna,
        title: "Secret",
      });
      followers.note.entriesOf = async () => [
        { sourceRef: `note:${note}`, kind: "fact", content: "Open" },
        {
          sourceRef: `note_section:${secret}`,
          kind: "fact",
          content: "Secret",
        },
      ];
      await markForBrain(
        sql,
        { type: "note", id: note, organisationId: org.id },
        [`note:${note}`],
      );
      const result = await runJob(
        "brain-follow",
        () => brainFollowJob(new Date()),
        {
          log: () => undefined,
          report: async () => undefined,
          record: async () => undefined,
          now: () => new Date(),
        },
      );
      expect(result).toMatchObject({
        status: "incomplete",
        reason: "marks_parked",
      });
      expect(requests.map(({ path }) => path)).toEqual(["forget"]);
      expect(store.size).toBe(0);
      expect(await markOf(note)).toMatchObject({
        parked_reason: "FOREIGN_ADDRESS",
        lease_token: null,
      });
      expect(lines().join()).toContain("code=FOREIGN_ADDRESS");
      expect(lines().join()).not.toContain("Secret");
    });

    it("a section that leaves the list of its note leaves the brain of the company", async () => {
      const note = await seedThing(client, org, {
        ownerUserId: anna,
        entries: [[`org:${org.id}`, "see"]],
      });
      const part = await seedThing(client, org, {
        noteId: note,
        ownerUserId: anna,
        inherits: true,
        title: "Part",
      });
      await mark(part, "note_section");
      await run();
      expect(written(part, "note_section")).toEqual(["company Part"]);
      await client.query(
        `UPDATE note_sections SET inherits = false WHERE id = $1`,
        [part],
      );
      await mark(part, "note_section");
      await run();
      expect(written(part, "note_section")).toEqual([`user:${anna} Part`]);
    });

    it("a report made from things goes where all of them go, and nowhere else", async () => {
      const open = () =>
        seedThing(client, org, {
          ownerUserId: anna,
          entries: [[`org:${org.id}`, "see"]],
        });
      const [one, two] = [await open(), await open()];
      let from: (string | null)[] = [one, two];
      followers.report = {
        addressesOf: async (_sql, { id }) => [`report:${id}`],
        entriesOf: async (_sql, { ref }) => [
          { sourceRef: `report:${ref.id}`, kind: "fact", content: "Sum" },
        ],
        madeFrom: async (_sql, { organisationId }) =>
          from.map((id) =>
            id === null ? null : { type: "note", id, organisationId },
          ),
      };
      const follow = async () => {
        await mark("r1", "report");
        await run();
        return written("r1", "report");
      };
      expect(await follow()).toEqual(["company Sum"]);
      await client.query(`UPDATE notes SET "accessKeys" = $2 WHERE id = $1`, [
        two,
        [`user:${anna}=own`],
      ]);
      expect(await follow()).toEqual([]);
      from = [one, null];
      expect(await follow()).toEqual([]);
      from = [one, randomUUID()];
      expect(await follow()).toEqual([]);
      from = [];
      expect(await follow()).toEqual([]);
      // Attack: the Lab hands in a thing of the company of somebody else.
      const other = await seedOrg(client);
      const theirs = await seedThing(client, other, {
        ownerUserId: anna,
        entries: [[`org:${other.id}`, "see"]],
      });
      const ofThisOne = followers.report.madeFrom;
      for (const sources of [[theirs], [one, theirs]]) {
        followers.report.madeFrom = async () =>
          sources.map((id) => ({
            type: "note",
            id,
            organisationId: id === theirs ? other.id : org.id,
          }));
        expect(await follow()).toEqual([]);
      }
      followers.report.madeFrom = ofThisOne;
      await dropOrg(client, other);
      from = [one];
      expect(await follow()).toEqual(["company Sum"]);
    });

    it("erased for good: every address it ever had is forgotten, although the row is gone", async () => {
      const id = await seedThing(client, org, {
        ownerUserId: anna,
        deletedAt: new Date(Date.now() - 40 * 86_400_000),
        deletedBy: anna,
        purgeAfter: new Date(Date.now() - 86_400_000),
      });
      followers.note.addressesOf = async (tx, { id: one }) => {
        const rows = await tx.query(`SELECT 1 FROM notes WHERE id = $1`, [one]);
        return rows.length === 0
          ? [`note:${one}`]
          : [`note:${one}`, `note:${one}#a`, `note:${one}#b`];
      };
      for (const address of ["", "#a", "#b"])
        store.set(`company note:${id}${address}`, "old");
      const { accessPurgeJob } = await import("@/server/jobs/access-purge");
      await accessPurgeJob(new Date());
      expect(await db.note.count({ where: { id } })).toBe(0);
      expect(store.size).toBe(0);
      expect(await markOf(id)).toBeUndefined();
    });
  });

  describe("when something goes wrong", () => {
    const shared = async (title = "Text") => {
      const id = await seedThing(client, org, {
        ownerUserId: anna,
        title,
        entries: [[`org:${org.id}`, "see"]],
      });
      return id;
    };
    /** Straight at the row, so that no run follows by itself. */
    const makePrivate = async (id: string) => {
      await client.query(`UPDATE notes SET "accessKeys" = $2 WHERE id = $1`, [
        id,
        [`user:${anna}=own`],
      ]);
      await mark(id);
    };

    it("a process that dies after the commit: the next run forgets", async () => {
      const id = await shared();
      store.set(`company note:${id}`, "Text");
      await makePrivate(id);
      expect(written(id)).toEqual(["company Text"]);
      await run();
      expect(written(id)).toEqual([`user:${anna} Text`]);
    });

    it("a forget that fails: no write, the mark stays, and it is tried again later", async () => {
      const id = await shared();
      onRequest = () => failed(500, "BOOM");
      await mark(id);
      expect(await run()).toEqual({
        done: 0,
        waiting: 1,
        parked: 0,
        failed: 1,
      });
      expect(requests.map(({ path }) => path)).toEqual(["forget"]);
      expect(await markOf(id)).toMatchObject({
        attempts: 1,
        later: true,
        lease_token: null,
      });
      onRequest = (_request, apply) => apply();
      expect((await run()).done).toBe(0);
      expect(await run({ now: inHours(1) })).toMatchObject({ done: 1 });
      expect(written(id)).toEqual(["company Text"]);
    });

    it("attack: the list narrows while a slow write for the company is on its way", async () => {
      const id = await shared();
      onRequest = async ({ path, body }, apply) => {
        if (path === "remember" && body.object?.visibility === "organisation") {
          onRequest = (_request, work) => work();
          await makePrivate(id);
        }
        return apply();
      };
      await mark(id);
      expect((await run()).done).toBe(1);
      expect(written(id)).toEqual([`user:${anna} Text`]);
      expect(await markOf(id)).toBeUndefined();
    });

    it("attack: the list narrows between the forget and the write: nothing goes to the company", async () => {
      const id = await shared();
      onRequest = async ({ path }, apply) => {
        if (path === "forget") {
          onRequest = (_request, work) => work();
          const answer = apply();
          await makePrivate(id);
          return answer;
        }
        return apply();
      };
      await mark(id);
      await run();
      expect(
        requests
          .filter(({ path }) => path === "remember")
          .map(({ body }) => circleOf(body.object)),
      ).toEqual([`user:${anna}`]);
    });

    it("attack: a lease that ran out, a second run that finished, and the first sends nothing more", async () => {
      const id = await shared();
      onRequest = async ({ path }, apply) => {
        if (path !== "forget") return apply();
        onRequest = (_request, work) => work();
        const answer = apply();
        // The first run sleeps longer than its lease. The list narrows, a second run does all of it.
        await client.query(`UPDATE notes SET "accessKeys" = $2 WHERE id = $1`, [
          id,
          [`user:${anna}=own`],
        ]);
        await mark(id);
        expect((await run({ now: inHours(1) })).done).toBe(1);
        return answer;
      };
      await mark(id);
      expect(await run()).toMatchObject({ done: 0, waiting: 0 });
      expect(requests.map(({ path }) => path)).toEqual([
        "forget",
        "forget",
        "remember",
      ]);
      expect(written(id)).toEqual([`user:${anna} Text`]);
    });

    it("a write nobody answered may arrive later: the lease stays, and the next run forgets first", async () => {
      const id = await shared();
      let late = () => undefined as unknown;
      onRequest = ({ path }, apply) => {
        if (path === "forget") return apply();
        late = apply;
        throw new DOMException("too slow", "TimeoutError");
      };
      await mark(id);
      expect(await run()).toMatchObject({ failed: 1, waiting: 1 });
      const held = await markOf(id);
      expect(held?.lease_token).not.toBeNull();
      await makePrivate(id);
      late();
      expect(written(id)).toEqual(["company Text"]);
      onRequest = (_request, apply) => apply();
      // Not before it cannot arrive any more.
      expect((await run()).done).toBe(0);
      expect((await run({ now: inHours(1) })).done).toBe(1);
      expect(written(id)).toEqual([`user:${anna} Text`]);
    });

    it.each([
      [403, "FORBIDDEN"],
      [402, "USAGE_LIMIT_REACHED"],
      [422, "VALIDATION"],
    ])(
      "a refusal (%i) parks the mark, red every night until it works",
      async (status, code) => {
        const id = await shared();
        onRequest = ({ path }, apply) =>
          path === "remember" ? failed(status, code) : apply();
        await mark(id);
        expect(await brainFollowJob(new Date())).toMatchObject({
          complete: false,
          reason: "marks_parked",
        });
        expect(await markOf(id)).toMatchObject({ parked_reason: code });
        // Later the same day it is left alone, and still red.
        const sent = requests.length;
        expect(await brainFollowJob(inHours(2))).toMatchObject({
          complete: false,
        });
        expect(requests).toHaveLength(sent);
        onRequest = (_request, apply) => apply();
        expect(await brainFollowJob(inHours(24))).toEqual({
          counts: { done: 1, waiting: 0, parked: 0, failed: 0 },
        });
      },
    );

    it("four organisations over their budget do not cost the fifth its night, and are not asked for every thing", async () => {
      const over = Array.from({ length: 4 }, () => randomUUID());
      for (const organisationId of over)
        for (let n = 0; n < 5; n += 1)
          await markForBrain(
            sql,
            { type: "note", id: `n${n}`, organisationId },
            [`note:n${n}`],
          );
      const id = await shared();
      await mark(id);
      // The last one in the queue.
      await client.query(
        `UPDATE brain_marks SET next_try_at = now() - interval '1 hour' WHERE organisation_id = ANY($1)`,
        [over],
      );
      onRequest = ({ organisationId }, apply) =>
        organisationId === org.id
          ? apply()
          : failed(402, "USAGE_LIMIT_REACHED");
      const { counts } = await brainFollowJob(new Date());
      expect(counts).toMatchObject({ done: 1, failed: 12, parked: 12 });
      expect(written(id)).toEqual(["company Text"]);
    });

    it("three things The Brain refuses do not hold up the rest of their organisation", async () => {
      const bad = [await shared("a"), await shared("b"), await shared("c")];
      const good = await shared("Good");
      for (const id of [...bad, good]) await mark(id);
      await client.query(
        `UPDATE brain_marks SET next_try_at = now() - interval '1 hour' WHERE object_id = ANY($1)`,
        [bad],
      );
      onRequest = ({ path, body }, apply) =>
        path === "remember" && body.content !== "Good"
          ? failed(422, "VALIDATION")
          : apply();
      expect(await run()).toMatchObject({ done: 1, parked: 3 });
      expect(written(good)).toEqual(["company Good"]);
    });

    it("an edge that answers nobody ends the night after ten tries, over all organisations", async () => {
      for (let n = 0; n < 6; n += 1) {
        const organisationId = randomUUID();
        for (const id of ["a", "b", "c"])
          await markForBrain(sql, { type: "note", id, organisationId }, [
            `note:${id}`,
          ]);
      }
      onRequest = () => failed(503, "DOWN");
      expect((await brainFollowJob(new Date())).counts).toMatchObject({
        failed: 10,
        waiting: 18,
      });
    });

    it("a wrong address or key keeps the mark, and the rest of the night is not spent on it", async () => {
      const ids = [];
      for (let n = 0; n < 6; n += 1) {
        ids.push(await shared());
        await mark(ids[n]);
      }
      onRequest = () => failed(404, "NO_ROUTE");
      expect(await run()).toMatchObject({ failed: 3, waiting: 6 });
      expect(requests).toHaveLength(3);
      // Those that were never tried come first the next time.
      onRequest = (_request, apply) => apply();
      expect((await run()).done).toBe(3);
      expect((await run({ now: inHours(2) })).done).toBe(3);
    });

    it("the setting is lost: the mark stays, also for a type that only forgets", async () => {
      vi.stubEnv("BRAIN_API_URL", "");
      const id = await shared();
      await mark(id);
      expect(await brainFollowJob(new Date())).toMatchObject({
        complete: false,
        counts: { failed: 1, waiting: 1 },
      });
      expect(await markOf(id)).toBeDefined();
      delete followers.note.entriesOf;
      expect(await brainFollowJob(inHours(2))).toMatchObject({
        counts: { done: 0, waiting: 1 },
      });
      expect(await markOf(id)).toBeDefined();
      expect(fetch).not.toHaveBeenCalled();
    });

    it("a follower that throws keeps the mark and tells no content", async () => {
      const id = await shared();
      followers.note.entriesOf = async () => {
        throw new TypeError("cannot read Secret title");
      };
      await mark(id);
      expect(await run()).toMatchObject({ failed: 1, waiting: 1 });
      expect(lines()).toEqual([
        `[memory] read failed source=examplelab organisation=${org.id} ref=note:${id} code=TypeError`,
      ]);
    });

    it("a request has far less time than the lease, whatever the Lab set", async () => {
      expect(REQUEST_LIMIT_MS).toBeLessThanOrEqual(30_000);
      expect(LEASE_MS).toBeGreaterThanOrEqual(5 * REQUEST_LIMIT_MS);
    });
  });

  describe("who works on it, and when", () => {
    it("two runs at once handle every mark once", async () => {
      const ids: string[] = [];
      for (let n = 0; n < 8; n += 1) {
        ids.push(await seedThing(client, org, { ownerUserId: anna }));
        await mark(ids[n]);
      }
      const outcomes = await Promise.all([run(), run()]);
      expect(outcomes[0].done + outcomes[1].done).toBe(8);
      expect(
        requests
          .filter(({ path }) => path === "forget")
          .map(({ body }) => body.sourceRef)
          .sort(),
      ).toEqual(ids.map((id) => `note:${id}`).sort());
    });

    it("a run for one organisation leaves the marks of the others alone", async () => {
      const other = randomUUID();
      await markForBrain(
        sql,
        { type: "note", id: "theirs", organisationId: other },
        ["note:theirs"],
      );
      const mine = await seedThing(client, org, { ownerUserId: anna });
      await mark(mine);
      expect(await run()).toMatchObject({ done: 1, waiting: 0 });
      expect(requests.map(({ organisationId }) => organisationId)).toEqual([
        org.id,
        org.id,
      ]);
      expect(await markOf("theirs", other)).toMatchObject({
        attempts: 0,
        lease_token: null,
      });
    });

    it("a mark under a lease is left alone, and taken once the lease ran out", async () => {
      const id = await seedThing(client, org, { ownerUserId: anna });
      await mark(id);
      await client.query(
        `UPDATE brain_marks SET lease_token = gen_random_uuid(), leased_until = now() + interval '4 minutes'`,
      );
      expect(await run()).toMatchObject({ done: 0, waiting: 1 });
      expect((await run({ now: inHours(0.1) })).done).toBe(1);
    });

    it("a hand-over outside `withAccessTx` leaves a mark, and the night takes it", async () => {
      const id = await seedThing(client, org, {
        ownerUserId: anna,
        title: "Kept",
        entries: [[`org:${org.id}`, "see"]],
      });
      store.set(`user:${anna} note:${id}`, "Kept");
      await db.$transaction(async (tx) => {
        const { fromPrisma } =
          await import("@/lib/platform-client/core/access-list");
        await handOver(fromPrisma(tx), {
          type: "note",
          organisationId: org.id,
          fromUserId: anna,
          toUserId: ben,
        });
      });
      expect(requests).toEqual([]);
      expect(await markOf(id)).toBeDefined();
      await brainFollowJob(new Date());
      expect(written(id)).toEqual(["company Kept"]);
    });

    it("an organisation whose writes are closed waits, the others do not, and the job stays green", async () => {
      const other = await seedOrg(client);
      try {
        const [here, there] = [
          await seedThing(client, org, { ownerUserId: anna }),
          await seedThing(client, other, { ownerUserId: anna }),
        ];
        await mark(here);
        await markThing(sql, followers, {
          type: "note",
          id: there,
          organisationId: other.id,
        });
        await closeWrites(org.id, { wait: async () => undefined });
        expect(await brainFollowJob(new Date())).toEqual({
          counts: { done: 1, waiting: 1, parked: 0, failed: 0 },
        });
        expect(
          requests.every(({ organisationId }) => organisationId === other.id),
        ).toBe(true);
        await openWrites(org.id);
        expect((await brainFollowJob(new Date())).counts.done).toBe(1);
      } finally {
        await client.query(
          `DELETE FROM access_migration WHERE organisation_id = $1`,
          [org.id],
        );
        await dropOrg(client, other);
      }
    });

    describe("the writes close while a mark is worked on", () => {
      const closing = () =>
        closeWrites(org.id, { wait: async () => undefined });
      afterEach(async () => {
        await client.query(
          `DELETE FROM access_migration WHERE organisation_id = $1`,
          [org.id],
        );
        forgetMaintenance();
      });

      it.each([
        ["the forget", "forget", ["forget"]],
        ["the write", "remember", ["forget", "remember"]],
      ])(
        "during %s: nothing is sent or noted after it, and the next run finishes",
        async (_what, path, sent) => {
          const id = await seedThing(client, org, { ownerUserId: anna });
          store.set(`company note:${id}`, "Of before");
          await mark(id);
          onRequest = async (request, apply) => {
            const answer = apply();
            if (request.path === path) await closing();
            return answer;
          };
          expect(await run()).toEqual({
            done: 0,
            waiting: 1,
            parked: 0,
            failed: 0,
          });
          expect(requests.map((request) => request.path)).toEqual(sent);
          expect(await markOf(id)).toMatchObject({
            attempts: 0,
            parked_reason: null,
          });
          expect(lines()).toEqual([]);

          onRequest = (_request, apply) => apply();
          await openWrites(org.id);
          // The lease of the run that stopped has to end first.
          expect(await run({ now: inHours(1) })).toMatchObject({
            done: 1,
            waiting: 0,
          });
          expect(written(id)).toEqual([`user:${anna} A title`]);
          expect(await markOf(id)).toBeUndefined();
        },
      );

      it("and The Brain refuses that request: it waits, it is no try that went wrong", async () => {
        const id = await seedThing(client, org, { ownerUserId: anna });
        await mark(id);
        onRequest = async () => {
          await closing();
          return failed(503, "BRAIN_STORE_UNAVAILABLE");
        };
        expect(await run()).toEqual({
          done: 0,
          waiting: 1,
          parked: 0,
          failed: 0,
        });
        expect(await markOf(id)).toMatchObject({ attempts: 0, later: false });
        onRequest = (_request, apply) => apply();
        await openWrites(org.id);
        expect((await run({ now: inHours(1) })).done).toBe(1);
      });

      it("closed after a person was erased: his marks are not touched, and they count as open", async () => {
        const gone = { type: "note", id: "gone", organisationId: org.id };
        await markForBrain(sql, gone, ["note:gone"]);
        const before = await markOf("gone");
        await closing();
        expect(await forgetErased(org.id)).toBe(1);
        expect(await markOf("gone")).toEqual(before);
        expect(requests).toEqual([]);

        await openWrites(org.id);
        expect(await forgetErased(org.id)).toBe(0);
        expect(await markOf("gone")).toBeUndefined();
      });
    });

    it("a slow Brain does not hold the click: it is answered after 10 seconds, and the mark waits", async () => {
      const id = await seedThing(client, org, { ownerUserId: anna });
      const owner = await actorOf(org.id, { userId: anna });
      let release = () => undefined as void;
      const reached = new Promise<void>((resolve) => {
        onRequest = (_request, apply) =>
          new Promise((answer) => {
            release = () => answer(apply());
            resolve();
          });
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const click = deleteNote(owner, id);
      await reached;
      expect(await markOf(id)).toBeDefined();
      vi.advanceTimersByTime(marksModule.CLICK_WAITS_MS);
      expect(await click).toEqual({ id, deleted: true });
      expect(await markOf(id)).toBeDefined();
      vi.useRealTimers();
      release();
      await vi.waitFor(async () => expect(await markOf(id)).toBeUndefined());
      expect(marksModule.CLICK_WAITS_MS).toBe(10_000);
    });
  });

  describe("an organisation is erased while a run is at work", () => {
    const { eraseBrainMarks, forgetErasure, requestMayArrive } = marksModule;

    it("the run sends nothing more", async () => {
      const id = await seedThing(client, org, { ownerUserId: anna });
      onRequest = async (_request, apply) => {
        onRequest = (_next, work) => work();
        await eraseBrainMarks(sql, org.id.toUpperCase());
        return apply();
      };
      await mark(id);
      expect(await run()).toMatchObject({ done: 0, failed: 0, waiting: 0 });
      expect(requests.map(({ path }) => path)).toEqual(["forget"]);
    });

    it('attack: with one write on its way the first answer is "not done", and the second run leaves nothing', async () => {
      const gone = await seedOrg(client);
      const id = await seedThing(client, gone, {
        ownerUserId: anna,
        title: "Late",
        entries: [[`org:${gone.id}`, "see"]],
      });
      const erase = () => deleteOrganisation(gone.id, randomUUID());
      const brainItems = (answer: Awaited<ReturnType<typeof erase>>) =>
        answer.items.filter(({ store: name }) => name === "brain");
      let first: Awaited<ReturnType<typeof erase>> | undefined;
      onRequest = async ({ path }, apply) => {
        if (path !== "remember") return apply();
        // The write left before the erasure and arrives after its forgetting.
        first = await erase();
        return apply();
      };
      await markThing(sql, followers, {
        type: "note",
        id,
        organisationId: gone.id,
      });
      await followMarks({ organisationId: gone.id });
      expect(first?.ok).toBe(false);
      expect(brainItems(first as never)).toEqual([
        expect.objectContaining({ outcome: "failed", detail: LATE }),
        expect.objectContaining({ outcome: "failed", detail: LATE }),
      ]);
      expect(first?.items).toContainEqual(
        expect.objectContaining({ target: "brain_marks", itemCount: 1 }),
      );
      expect(written(id)).toEqual(["company Late"]);

      // Asked again before the write can no longer arrive: still not done.
      expect((await erase()).ok).toBe(false);
      await client.query(
        `UPDATE brain_marks SET leased_until = now() - interval '1 second' WHERE organisation_id = $1`,
        [gone.id],
      );
      onRequest = () => failed(503, "DOWN");
      expect((await erase()).ok).toBe(false);
      onRequest = (_request, apply) => apply();
      store.set(`company note:${id}`, "Late");
      expect((await erase()).ok).toBe(true);
      expect(store.size).toBe(0);
      const { rows } = await client.query(
        `SELECT 1 FROM brain_marks WHERE organisation_id = $1`,
        [gone.id],
      );
      expect(rows).toEqual([]);
    });

    it("the marks of another organisation stay, and it is told nothing", async () => {
      const other = randomUUID();
      const theirs = async () =>
        (
          await client.query(
            `SELECT object_id, lease_token IS NOT NULL AS held FROM brain_marks WHERE organisation_id = $1 ORDER BY 1`,
            [other],
          )
        ).rows;
      for (const organisationId of [org.id, other])
        for (const id of ["free", "held"])
          await markForBrain(sql, { type: "note", id, organisationId }, [
            `note:${id}`,
          ]);
      await client.query(
        `UPDATE brain_marks SET lease_token = gen_random_uuid(), leased_until = now() + interval '1 minute'
          WHERE object_id = 'held' AND organisation_id = $1`,
        [other],
      );
      const before = [
        { object_id: "free", held: false },
        { object_id: "held", held: true },
      ];
      // Nobody works for this one, so nothing may still arrive for it.
      expect(await eraseBrainMarks(sql, org.id)).toBe(2);
      expect(await requestMayArrive(sql, org.id)).toBe(false);
      expect(await theirs()).toEqual(before);

      expect(await eraseBrainMarks(sql, other)).toBe(2);
      expect(await requestMayArrive(sql, other)).toBe(true);
      expect(await requestMayArrive(sql, org.id)).toBe(false);
      await client.query(
        `UPDATE brain_marks SET leased_until = now() - interval '1 second' WHERE organisation_id = $1`,
        [other],
      );
      await forgetErasure(sql, org.id);
      expect(await theirs()).toEqual([{ object_id: "-", held: false }]);
      await forgetErasure(sql, other);
      expect(await theirs()).toEqual([]);
    });

    it("attack: the export says nothing about the marks, not even that there are any", async () => {
      const secret = await seedThing(client, org, {
        ownerUserId: ben,
        title: "Of Ben alone",
      });
      await mark(secret);
      const exported = await exportOrganisation(org.id);
      expect(await markOf(secret)).toBeDefined();
      expect(Object.keys(exported.entities)).not.toContain("brain_marks");
      expect(JSON.stringify(exported)).not.toContain(secret);
    });

    it("only a mark somebody held leaves a trace, which no run touches and time removes", async () => {
      await markForBrain(
        sql,
        { type: "note", id: "n1", organisationId: org.id },
        ["note:n1"],
      );
      expect(await eraseBrainMarks(sql, org.id)).toBe(1);
      expect(await requestMayArrive(sql, org.id)).toBe(false);
      const rows = async () =>
        (await client.query(`SELECT * FROM brain_marks`)).rows;
      expect(await rows()).toEqual([]);

      for (const id of ["n1", "n2"])
        await markForBrain(sql, { type: "note", id, organisationId: org.id }, [
          `note:${id}`,
        ]);
      await client.query(
        `UPDATE brain_marks SET lease_token = gen_random_uuid(), leased_until = now() + interval '1 minute' WHERE object_id = 'n1'`,
      );
      expect(await eraseBrainMarks(sql, org.id)).toBe(2);
      expect(await rows()).toMatchObject([
        { object_id: "-", source_refs: [], lease_token: null },
      ]);
      expect(await requestMayArrive(sql, org.id)).toBe(true);
      expect(await run({ now: inHours(1) })).toEqual({
        done: 0,
        waiting: 0,
        parked: 0,
        failed: 0,
      });
      // Asked again too early: it is still there, also after a second erasure.
      await forgetErasure(sql, org.id);
      expect(await eraseBrainMarks(sql, org.id)).toBe(0);
      expect(await requestMayArrive(sql, org.id)).toBe(true);
      await client.query(
        `UPDATE brain_marks SET leased_until = now() - interval '1 second'`,
      );
      expect(await requestMayArrive(sql, org.id)).toBe(false);
      await forgetErasure(sql, org.id);
      expect(await rows()).toEqual([]);
    });
  });
});
