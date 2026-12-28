import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import { Client } from "pg";
import {
  afterAll,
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

/** The nightly jobs of the access lists and the scope of the retention job, on real rows. */
const forgotten = vi.hoisted(() => [] as string[]);
vi.mock("server-only", () => ({}));
vi.mock("@/lib/platform/memory", async (original) => ({
  ...(await original<typeof import("@/lib/platform/memory")>()),
  brainConfigState: () => ({ state: "ok" }),
  brain: () => ({
    forget: async (_who: unknown, { sourceRef }: { sourceRef: string }) => {
      forgotten.push(sourceRef);
      return { deleted: 1 };
    },
  }),
}));

const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;

const { db } = await import("@/lib/db");
const { JOBS, retentionScope, retentionStore } =
  await import("@/server/jobs/jobs");
const { accessRegistry } = await import("@/lib/access/registry");
const { closeWrites, forgetMaintenance, openWrites } =
  await import("@/lib/access/maintenance");
const { accessHealth } = await import("@/server/access/health");
const { SCHEDULED_JOBS } = await import("@/server/jobs/heartbeat");
const { RETENTION_REGISTRY } = await import("@/server/retention/registry");

const DAY = 86_400_000;

describe.skipIf(!url)("the nightly jobs", () => {
  const client = new Client({ connectionString: url });
  const [anna, ben] = [randomUUID(), randomUUID()];
  let org: SeededOrg;
  let other: SeededOrg;
  const now = new Date();
  const ago = (days: number) => new Date(now.getTime() - days * DAY);
  const exists = async (id: string) =>
    (await db.note.count({ where: { id } })) === 1;

  beforeAll(async () => {
    await client.connect();
    org = await seedOrg(client);
    other = await seedOrg(client);
  });
  beforeEach(async () => {
    forgotten.length = 0;
    forgetMaintenance();
    for (const method of ["warn", "log", "error"] as const)
      vi.spyOn(console, method).mockImplementation(() => undefined);
    await db.note.deleteMany({
      where: { organisationId: { in: [org.id, other.id] } },
    });
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await dropOrg(client, org);
    await dropOrg(client, other);
    await client.end();
    await db.$disconnect();
  });

  describe("access-reconcile", () => {
    const reconcile = () => JOBS["access-reconcile"]!(now);

    it("repairs wrong keys, says so, and the next clean night clears the health answer", async () => {
      const id = await seedThing(client, org, {
        ownerUserId: anna,
        entries: [[`user:${ben}`, "see"]],
      });
      const right = (await db.note.findUniqueOrThrow({ where: { id } }))
        .accessKeys;
      await client.query(`UPDATE notes SET "accessKeys" = '{}' WHERE id = $1`, [
        id,
      ]);

      expect(await reconcile()).toMatchObject({
        complete: false,
        reason: "keys_drift",
        counts: { repaired: 1 },
      });
      expect(
        (await db.note.findUniqueOrThrow({ where: { id } })).accessKeys,
      ).toEqual(right);
      expect((await accessHealth()).keysDrift).toBe(1);

      const clean = await reconcile();
      expect(clean.complete).not.toBe(false);
      expect(clean.counts.repaired).toBe(0);
      expect((await accessHealth()).keysDrift).toBe(0);
    });

    it("waits while an organisation is on its way to the lists", async () => {
      const id = await seedThing(client, org, { ownerUserId: anna });
      await client.query(`UPDATE notes SET "accessKeys" = '{}' WHERE id = $1`, [
        id,
      ]);
      await client.query(
        `INSERT INTO access_migration (organisation_id, export_checksum) VALUES ($1, '')`,
        [other.id],
      );
      expect(await reconcile()).toEqual({
        counts: { moving: 1 },
        complete: false,
        reason: "migration_open",
      });
      expect(
        (await db.note.findUniqueOrThrow({ where: { id } })).accessKeys,
      ).toEqual([]);
      await client.query(
        `UPDATE access_migration SET completed_at = now() WHERE organisation_id = $1`,
        [other.id],
      );
      expect(await reconcile()).toMatchObject({ reason: "keys_drift" });
      await client.query(
        `DELETE FROM access_migration WHERE organisation_id = $1`,
        [other.id],
      );
    });
  });

  it("access-reconcile waits as long as the writes of an organisation are closed, also after its final run completed", async () => {
    const id = await seedThing(client, org, { ownerUserId: anna });
    await client.query(`UPDATE notes SET "accessKeys" = '{}' WHERE id = $1`, [
      id,
    ]);
    const keys = async () =>
      (await db.note.findUniqueOrThrow({ where: { id } })).accessKeys;
    await closeWrites(other.id, { wait: async () => undefined });
    await client.query(
      `UPDATE access_migration SET completed_at = now() WHERE organisation_id = $1`,
      [other.id],
    );
    // A wait and no failure: nothing is reported, and the wrong keys are found after the opening.
    expect(await JOBS["access-reconcile"]!(now)).toEqual({
      counts: { waiting: 1 },
    });
    expect(await keys()).toEqual([]);
    await openWrites(other.id);
    expect(await JOBS["access-reconcile"]!(now)).toMatchObject({
      reason: "keys_drift",
    });
    expect(await keys()).toEqual([`user:${anna}=own`]);
    await client.query(
      `DELETE FROM access_migration WHERE organisation_id = $1`,
      [other.id],
    );
  });

  describe("access-purge", () => {
    const purge = () => JOBS["access-purge"]!(now);
    const trashed = (days: number, inside: SeededOrg = org) =>
      seedThing(client, inside, {
        ownerUserId: anna,
        deletedAt: ago(days),
        deletedBy: anna,
        purgeAfter: new Date(ago(days).getTime() + 30 * DAY),
      });

    it("erases what is due and nothing else, and The Brain forgets it", async () => {
      const [due, waiting, live] = [
        await trashed(31),
        await trashed(29),
        await seedThing(client, org, { ownerUserId: anna }),
      ];
      expect(await purge()).toEqual({
        counts: { purged: 1, skipped: 0, waiting: 0 },
      });
      expect(await Promise.all([due, waiting, live].map(exists))).toEqual([
        false,
        true,
        true,
      ]);
      expect(await db.accessEntry.count({ where: { objectId: due } })).toBe(0);
      expect(forgotten).toEqual([`note:${due}`]);
    });

    it("a locked note goes on its date, and a part of somebody else keeps the whole", async () => {
      const locked = await seedThing(client, org, {
        ownerUserId: anna,
        lockedAt: ago(40),
        purgeAfter: ago(10),
      });
      const shared = await trashed(40);
      await seedThing(client, org, { noteId: shared, ownerUserId: ben });
      const { counts } = await purge();
      expect(counts).toMatchObject({ purged: 1, skipped: 1 });
      expect([await exists(locked), await exists(shared)]).toEqual([
        false,
        true,
      ]);
    });

    it("an organisation with closed writes waits, the others do not", async () => {
      const [closed, open] = [await trashed(31), await trashed(31, other)];
      await closeWrites(org.id, { wait: async () => undefined });
      expect(await purge()).toEqual({
        counts: { purged: 1, skipped: 0, waiting: 1 },
      });
      expect([await exists(closed), await exists(open)]).toEqual([true, false]);
      await openWrites(org.id);
      await client.query(
        `DELETE FROM access_migration WHERE organisation_id = $1`,
        [org.id],
      );
    });
  });

  it("all are watched, protect data, and are started by the host's cron script", () => {
    const script = readFileSync(
      path.resolve(__dirname, "..", "..", "ops", "cron", "access-nightly.sh"),
      "utf8",
    );
    for (const name of ["access-reconcile", "access-purge", "brain-follow"]) {
      expect(SCHEDULED_JOBS.find((job) => job.name === name)).toMatchObject({
        windowHours: 26,
        intervalMinutes: 1440,
        protectsData: true,
      });
      expect(/^for JOB in (.+); do$/m.exec(script)?.[1]?.split(" ")).toContain(
        name,
      );
    }
  });

  describe("retention", () => {
    const notes = RETENTION_REGISTRY.find((entry) => entry.table === "notes")!;
    const { note } = accessRegistry.types;
    const silent = {
      types: { note: { ...note!, retention: undefined } },
    } as unknown as typeof accessRegistry;

    it("redacts a private note only because its type declares that notes expire", async () => {
      const mine = await seedThing(client, org, {
        ownerUserId: anna,
        createdAt: ago(400),
      });
      const ofTheLab = await seedThing(client, org, {
        managedBy: org.place,
        createdAt: ago(400),
      });
      const titles = async () =>
        Promise.all(
          [mine, ofTheLab].map(
            async (id) =>
              (await db.note.findUniqueOrThrow({ where: { id } })).title,
          ),
        );

      const undeclared = retentionStore(silent);
      const before = await undeclared.countLive("notes");
      expect(await retentionStore().countLive("notes")).toBeGreaterThan(before);
      expect(
        await undeclared.redactExpired(notes, ago(365), now),
      ).toBeGreaterThanOrEqual(1);
      expect(await titles()).toEqual(["A title", "[redacted]"]);

      await retentionStore().redactExpired(notes, ago(365), now);
      expect(await titles()).toEqual(["[redacted]", "[redacted]"]);
    });

    it("every table the job knows has its scope", () => {
      expect(retentionScope("notes")).toEqual({});
      expect(retentionScope("notes", silent)).toEqual({ ownerUserId: null });
      expect(retentionScope("job_runs")).toEqual({});
    });
  });
});
