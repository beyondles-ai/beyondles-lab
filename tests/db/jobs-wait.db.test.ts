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
import { dropOrg, seedOrg, type SeededOrg } from "./seed";

/**
 * Jobs while the writes of an organisation are closed (src/lib/access/jobs-wait.ts),
 * on real rows and the real switch: a sweep leaves the organisation out and finds
 * its rows later, a job of one organisation goes back into the queue.
 */
const afterForget = vi.hoisted(() => ({
  run: async (): Promise<void> => undefined,
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/platform/memory", async (original) => ({
  ...(await original<typeof import("@/lib/platform/memory")>()),
  brainConfigState: () => ({ state: "ok" }),
  brain: () => ({
    forget: async () => {
      await afterForget.run();
      return { deleted: 0 };
    },
  }),
}));

const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;

const { db } = await import("@/lib/db");
const { ServiceError } = await import("@/lib/service-errors");
const { defineAccessRegistry } =
  await import("@/lib/platform-client/core/access-list");
const { assertWritesOpen, closeWrites, forgetMaintenance, openWrites } =
  await import("@/lib/access/maintenance");
const {
  closedOrganisationIds,
  jobMayRun,
  openOrganisationsOnly,
  runOrPutBack,
} = await import("@/lib/access/jobs-wait");
const { accessPurgeJob } = await import("@/server/jobs/access-purge");
const { prismaRetentionStore, realJobDeps, retentionStore } =
  await import("@/server/jobs/jobs");
const { registerAccessJobs } = await import("@/server/jobs/access-jobs");
const { RETENTION_REGISTRY } = await import("@/server/retention/registry");

const DAY = 86_400_000;

describe.skipIf(!url)("jobs in the pause", () => {
  const client = new Client({ connectionString: url });
  const anna = randomUUID();
  const now = new Date();
  const ago = (days: number) => new Date(now.getTime() - days * DAY);
  let org: SeededOrg;
  let other: SeededOrg;
  /** Its rows hold the id in capitals; the switch keeps it in lower case. */
  let loud: SeededOrg;

  const close = (id: string) =>
    closeWrites(id, { wait: async () => undefined });
  const note = async (id: string) => db.note.findUnique({ where: { id } });

  beforeAll(async () => {
    await client.connect();
    org = await seedOrg(client);
    other = await seedOrg(client);
    const id = randomUUID().toUpperCase();
    await client.query(
      `INSERT INTO organisations (id, slug, name, "updatedAt") VALUES ($1, 'x', 'X', now())`,
      [id],
    );
    loud = { id, place: `group:product-admins:examplelab:${id}` };
  });
  beforeEach(() => {
    for (const method of ["warn", "log", "error"] as const)
      vi.spyOn(console, method).mockImplementation(() => undefined);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    afterForget.run = async () => undefined;
    const ids = [org.id, other.id, loud.id];
    await db.note.deleteMany({ where: { organisationId: { in: ids } } });
    await client.query(
      `DELETE FROM access_migration WHERE organisation_id = ANY($1::text[])`,
      [ids.map((id) => id.toLowerCase())],
    );
    forgetMaintenance();
  });
  afterAll(async () => {
    for (const one of [org, other, loud]) await dropOrg(client, one);
    await client.end();
    await db.$disconnect();
  });

  describe("which organisations are closed", () => {
    it("names the closed ones only, read fresh, and none is no condition at all", async () => {
      expect(await openOrganisationsOnly()).toEqual({});
      expect(await jobMayRun(org.id)).toBe(true);
      // A rehearsal, and a final run that was taken back, close nothing.
      await client.query(
        `INSERT INTO access_migration (organisation_id, export_checksum, report)
         VALUES ($1, '', '{"last": {"mode": "rehearsal"}}'), ($2, '', '{"finalRun": null}')`,
        [other.id, loud.id.toLowerCase()],
      );
      expect(await closedOrganisationIds()).toEqual([]);

      await close(org.id);
      expect(await closedOrganisationIds()).toEqual([org.id]);
      expect(await jobMayRun(org.id)).toBe(false);
      expect(await jobMayRun(org.id.toUpperCase())).toBe(false);
      expect(await jobMayRun(other.id)).toBe(true);

      await openWrites(org.id);
      expect(await closedOrganisationIds()).toEqual([]);
      expect(await jobMayRun(org.id)).toBe(true);
    });

    it("an id with a sign that means anything in a pattern closes itself alone", async () => {
      const [mine, likeMine] = ["wait_a%", "waitXabc"];
      for (const id of [mine, likeMine])
        await client.query(
          `INSERT INTO organisations (id, slug, name, "updatedAt") VALUES ($1, 'x', 'X', now())`,
          [id],
        );
      try {
        const kept = await seedThing(
          client,
          { id: likeMine, place: "" },
          { ownerUserId: anna },
        );
        await seedThing(client, { id: mine, place: "" }, { ownerUserId: anna });
        await close(mine);
        const found = await db.note.findMany({
          where: {
            AND: [
              await openOrganisationsOnly(),
              { organisationId: { in: [mine, likeMine] } },
            ],
          },
          select: { id: true },
        });
        expect(found).toEqual([{ id: kept }]);
      } finally {
        await client.query(`DELETE FROM organisations WHERE id = ANY($1)`, [
          [mine, likeMine],
        ]);
        await client.query(
          `DELETE FROM access_migration WHERE organisation_id = $1`,
          [mine],
        );
      }
    });
  });

  describe("retention", () => {
    const notes = RETENTION_REGISTRY.find((entry) => entry.table === "notes")!;
    const sections = RETENTION_REGISTRY.find(
      (entry) => entry.table === "note_sections",
    )!;

    it("leaves a closed organisation out, also in capitals, and finds its rows after opening", async () => {
      const seed = (inside: SeededOrg) =>
        seedThing(client, inside, { ownerUserId: anna, createdAt: ago(400) });
      const [shut, capitals, open] = [
        await seed(org),
        await seed(loud),
        await seed(other),
      ];
      const section = await seedThing(client, org, {
        noteId: shut,
        createdAt: ago(400),
      });
      const store = retentionStore();
      const titles = async () =>
        Promise.all(
          [shut, capitals, open].map(async (id) => (await note(id))?.title),
        );
      const sectionTitle = async () =>
        (await db.noteSection.findUniqueOrThrow({ where: { id: section } }))
          .title;
      const live = await store.countLive("notes");
      const expired = await store.countExpired("notes", ago(365));

      await close(org.id);
      await close(loud.id);
      // Counted as they are redacted: the share guard must not judge by rows the job leaves alone.
      expect(await store.countLive("notes")).toBe(live - 2);
      expect(await store.countExpired("notes", ago(365))).toBe(expired - 2);
      await store.redactExpired(notes, ago(365), now);
      await store.redactExpired(sections, ago(365), now);
      expect(await titles()).toEqual(["A title", "A title", "[redacted]"]);
      expect(await sectionTitle()).toBe("A title");

      await openWrites(org.id);
      await openWrites(loud.id);
      await store.redactExpired(notes, ago(365), now);
      await store.redactExpired(sections, ago(365), now);
      expect(await titles()).toEqual(Array(3).fill("[redacted]"));
      expect(await sectionTitle()).toBe("[redacted]");
    });

    it("the store that counts over every organisation cannot redact", () => {
      expect(Object.keys(prismaRetentionStore).sort()).toEqual([
        "countExpired",
        "countLive",
      ]);
    });
  });

  describe("access-purge", () => {
    const due = (inside: SeededOrg, days = 40) =>
      seedThing(client, inside, {
        ownerUserId: anna,
        deletedAt: ago(days),
        deletedBy: anna,
        purgeAfter: ago(days - 30),
      });

    it("two types and one closed organisation: only the open one loses what is due", async () => {
      const [shut, gone] = [await due(org), await due(other)];
      const around = await seedThing(client, other, { ownerUserId: anna });
      const section = await seedThing(client, other, {
        noteId: around,
        ownerUserId: anna,
        deletedAt: ago(40),
        deletedBy: anna,
        purgeAfter: ago(10),
      });
      await close(org.id);
      expect(await accessPurgeJob(now)).toEqual({
        counts: { purged: 2, skipped: 0, waiting: 1 },
      });
      expect(await note(shut)).not.toBeNull();
      expect(await note(gone)).toBeNull();
      expect(await note(around)).not.toBeNull();
      expect(await db.noteSection.count({ where: { id: section } })).toBe(0);

      await openWrites(org.id);
      expect(await accessPurgeJob(now)).toEqual({
        counts: { purged: 1, skipped: 0, waiting: 0 },
      });
      expect(await note(shut)).toBeNull();
    });

    it("stops where it is when the writes close while it is at work", async () => {
      const around = await seedThing(client, org, { ownerUserId: anna });
      const section = await seedThing(client, org, {
        noteId: around,
        ownerUserId: anna,
        deletedAt: ago(40),
        deletedBy: anna,
        purgeAfter: ago(10),
      });
      const waiting = await due(org);
      // Sections go first. Once theirs are gone the writes close, and the note stays.
      afterForget.run = () => close(org.id);
      expect((await accessPurgeJob(now)).counts.waiting).toBe(1);
      expect(await db.noteSection.count({ where: { id: section } })).toBe(0);
      expect(await note(waiting)).not.toBeNull();
    });

    it("a Lab without types has nothing to erase and touches nothing", async () => {
      const waiting = await due(org);
      const empty = defineAccessRegistry({
        productKey: "examplelab",
        types: {},
      });
      expect(await accessPurgeJob(now, empty)).toEqual({
        counts: { purged: 0, skipped: 0, waiting: 0 },
      });
      expect(await note(waiting)).not.toBeNull();
    });

    it("takes table and columns from the registry of the Lab, whatever they are called", async () => {
      await client.query(`CREATE TABLE "wait Reports" (
        key text PRIMARY KEY, organisation_id text, name text, owner_user_id text, managed_by text,
        created_by text, inherits boolean NOT NULL DEFAULT false, access_version int NOT NULL DEFAULT 1,
        first_shared_at timestamptz, private_history text NOT NULL DEFAULT 'known', deleted_at timestamptz,
        deleted_by text, locked_at timestamptz, purge_after timestamptz, access_keys text[] NOT NULL DEFAULT '{}',
        created_at timestamptz NOT NULL DEFAULT now())`);
      try {
        const reports = defineAccessRegistry({
          productKey: "examplelab",
          types: {
            report: {
              table: "wait Reports",
              idColumn: "key",
              columns: "snake",
              titleColumn: "name",
              usable: false,
              link: (id) => `/reports/${id}`,
              labels: { en: "Report", de: "Bericht" },
              retention: "deletable",
            },
          },
        });
        const insert = (
          key: string,
          inside: string | null,
          date: Date | null,
        ) =>
          client.query(
            `INSERT INTO "wait Reports" (key, organisation_id, name, owner_user_id, access_keys, deleted_at, deleted_by, purge_after)
             VALUES ($1, $2, 'A report', $3, ARRAY['user:' || $3 || '=own'], $4, $3, $4)`,
            [key, inside, anna, date],
          );
        await insert("due", org.id, ago(1));
        await insert("later", org.id, new Date(now.getTime() + DAY));
        await insert("alive", other.id, null);
        // No organisation: nobody's trash. It belongs to nobody this job could ask for.
        await insert("nobody", null, ago(1));
        expect(await accessPurgeJob(now, reports)).toEqual({
          counts: { purged: 1, skipped: 0, waiting: 0 },
        });
        const { rows } = await client.query<{ key: string }>(
          `SELECT key FROM "wait Reports" ORDER BY key`,
        );
        expect(rows.map(({ key }) => key)).toEqual([
          "alive",
          "later",
          "nobody",
        ]);
      } finally {
        await client.query(`DROP TABLE "wait Reports"`);
      }
    });

    it("a type without a column of the organisation is refused, never skipped in silence", async () => {
      const { note: known } = (await import("@/lib/access/registry"))
        .accessRegistry.types;
      const registry = defineAccessRegistry({
        productKey: "examplelab",
        types: {
          note: {
            ...known!,
            parts: undefined,
            columns: { ...known!.columns, organisationId: null },
          },
        },
      });
      await expect(accessPurgeJob(now, registry)).rejects.toThrow(
        /note has no organisation column/,
      );
    });
  });

  it("a run under a worker that fails is written to job_runs and reported once", async () => {
    const before = await db.jobRun.findUnique({
      where: { name: "access-purge" },
    });
    const reports: string[] = [];
    const handlers = new Map<string, () => Promise<unknown>>();
    await registerAccessJobs(
      {
        createQueue: async () => undefined,
        schedule: async () => undefined,
        work: async (name, handler) => void handlers.set(name, handler),
      },
      {
        ...realJobDeps(),
        report: async ({ name, status, reason }) =>
          void reports.push(`${name} ${status} ${reason}`),
      },
    );
    await client.query(`ALTER TABLE notes RENAME TO notes_away`);
    try {
      await expect(handlers.get("access-purge")!()).resolves.toBeUndefined();
    } finally {
      await client.query(`ALTER TABLE notes_away RENAME TO notes`);
    }
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatch(/^access-purge incomplete \w+$/);
    const row = await db.jobRun.findUniqueOrThrow({
      where: { name: "access-purge" },
    });
    expect(row.lastStatus).toBe("incomplete");
    expect(row.lastSuccessAt).toEqual(before?.lastSuccessAt ?? null);
  });

  /**
   * A queue without retries, as PodcastLab has one: a job that throws is gone.
   * One job per key may wait; a second one is answered with `null`.
   */
  function queue() {
    const waiting: { key: string; organisationId: string }[] = [];
    const lost: unknown[] = [];
    const send = async (key: string, organisationId: string) => {
      if (waiting.some((job) => job.key === key)) return null;
      waiting.push({ key, organisationId });
      return key;
    };
    const next = async (work: () => Promise<unknown>) => {
      const job = waiting.shift();
      if (!job) return undefined;
      try {
        return await runOrPutBack(
          {
            organisationId: job.organisationId,
            putBack: () => send(job.key, job.organisationId),
          },
          work,
        );
      } catch (error) {
        lost.push(error);
        return undefined;
      }
    };
    return { waiting, lost, send, next };
  }

  describe("a job of one organisation", () => {
    it("open: runs once and hands its answer on", async () => {
      const putBack = vi.fn();
      const work = vi.fn(async () => "done");
      expect(
        await runOrPutBack({ organisationId: org.id, putBack }, work),
      ).toBe("done");
      expect(work).toHaveBeenCalledTimes(1);
      expect(putBack).not.toHaveBeenCalled();
    });

    it("closed for longer than any retry: runs exactly once after opening", async () => {
      const jobs = queue();
      const work = vi.fn(async () => "done");
      await jobs.send("a", org.id);
      await close(org.id);
      for (let i = 0; i < 40; i += 1)
        expect(await jobs.next(work)).toBe("waits");
      expect(work).not.toHaveBeenCalled();
      await openWrites(org.id);
      expect(await jobs.next(work)).toBe("done");
      expect(await jobs.next(work)).toBeUndefined();
      expect(work).toHaveBeenCalledTimes(1);
      expect(jobs.lost).toEqual([]);
    });

    it("waits two minutes, and one with the same key that waits already is enough", async () => {
      const jobs = queue();
      await jobs.send("a", org.id);
      await close(org.id);
      const asked: number[] = [];
      const outcome = await runOrPutBack(
        {
          organisationId: org.id,
          putBack: (afterSeconds) => {
            asked.push(afterSeconds);
            return jobs.send("a", org.id);
          },
        },
        async () => "done",
      );
      expect(outcome).toBe("waits");
      expect(asked).toEqual([120]);
      expect(jobs.waiting).toHaveLength(1);
    });

    it("the writes close while it is at work: the save is refused, the job comes back", async () => {
      const jobs = queue();
      const id = await seedThing(client, org, { ownerUserId: anna });
      const save = async () => {
        await assertWritesOpen(org.id);
        await db.note.update({ where: { id }, data: { body: "saved" } });
      };
      await jobs.send("a", org.id);
      expect(
        await jobs.next(async () => {
          await close(org.id);
          await save();
        }),
      ).toBe("waits");
      expect((await note(id))?.body).not.toBe("saved");
      expect(jobs.waiting).toHaveLength(1);
      await openWrites(org.id);
      await jobs.next(save);
      expect((await note(id))?.body).toBe("saved");
      expect(jobs.waiting).toEqual([]);
    });

    it("attack: the mail is out, then the writes close, and the second run sends none", async () => {
      const jobs = queue();
      const id = await seedThing(client, org, { ownerUserId: anna });
      const mails: string[] = [];
      let first = true;
      // The way docs/ACCESS-LISTS.md asks for: the mark is committed before the effect.
      const work = async () => {
        if ((await note(id))?.body !== "is being sent") {
          await assertWritesOpen(org.id);
          await db.note.update({
            where: { id },
            data: { body: "is being sent" },
          });
          mails.push("one");
        }
        if (first) await close(org.id);
        first = false;
        await assertWritesOpen(org.id);
        await db.note.update({ where: { id }, data: { title: "Sent" } });
        return "done";
      };
      await jobs.send("a", org.id);
      expect(await jobs.next(work)).toBe("waits");
      await openWrites(org.id);
      expect(await jobs.next(work)).toBe("done");
      expect(mails).toEqual(["one"]);
      expect((await note(id))?.title).toBe("Sent");
    });

    it.each([
      ["another refusal of the Lab", () => new ServiceError("conflict", "no")],
      [
        "the same word from somebody else's service",
        () => Object.assign(new Error("no"), { code: "maintenance" }),
      ],
    ])("%s is not put back, the queue's own way holds", async (_name, make) => {
      const putBack = vi.fn();
      const error = make();
      await expect(
        runOrPutBack({ organisationId: org.id, putBack }, async () => {
          throw error;
        }),
      ).rejects.toBe(error);
      expect(putBack).not.toHaveBeenCalled();
    });

    it("a queue that does not take it back is an error, so the normal retry takes over", async () => {
      await close(org.id);
      await expect(
        runOrPutBack(
          {
            organisationId: org.id,
            putBack: async () => Promise.reject(new Error("queue down")),
          },
          async () => "done",
        ),
      ).rejects.toThrow("queue down");
    });
  });
});
