import { brainFollowJob } from "@/lib/access/brain-follow";
import {
  openOrganisationsOnly,
  type OpenOrganisations,
} from "@/lib/access/jobs-wait";
import { accessRegistry } from "@/lib/access/registry";
import { db } from "@/lib/db";
import type { AccessRegistry } from "@/lib/platform-client/core/access-list";
import { reportOps } from "@/lib/platform/ops";
import { accessPurgeJob } from "@/server/jobs/access-purge";
import { accessReconcileJob } from "@/server/jobs/access-reconcile";
import { jobCheck, reportJobRun } from "@/server/jobs/alert";
import { PENDING_STATUS, runHeartbeat } from "@/server/jobs/heartbeat";
import type { JobDeps, JobOutcome, JobResult } from "@/server/jobs/run-job";
import { redactedValues } from "@/server/retention/redaction";
import {
  runRetention,
  type RetentionStore,
} from "@/server/retention/retention-job";

/**
 * The runnable jobs of this Lab and their real (database, platform door)
 * dependencies. `scripts/run-job.ts <name>` runs one of them through the job
 * frame; the host's cron calls that script (docs/FRAME.md 7a).
 */

/**
 * Which rows the retention job may touch (Dev #453, plan G5): the period of a
 * type that declares `retention: { expires: true }` in the access registry
 * holds for every row; without it only for things that belong to no person.
 * Erasing the text of somebody's private thing must be a promise of the type,
 * never a side effect of a period in a setting.
 */
export function retentionScope(
  table: string,
  registry: Pick<AccessRegistry, "types"> = accessRegistry,
): { ownerUserId?: null } {
  const type = Object.values(registry.types).find((one) => one.table === table);
  const expires =
    type !== undefined &&
    typeof type.retention === "object" &&
    type.retention.expires;
  return type === undefined || expires ? {} : { ownerUserId: null };
}

/**
 * Prisma store for the retention job. One `case` per registry table. While the
 * writes of an organisation are closed its rows are neither counted nor
 * redacted; the next run after the opening finds them.
 */
export function retentionStore(
  registry: Pick<AccessRegistry, "types"> = accessRegistry,
  open: () => Promise<OpenOrganisations> = openOrganisationsOnly,
): RetentionStore {
  const live = async (table: string) => {
    const rows = { redactedAt: null, ...retentionScope(table, registry) };
    const others = await open();
    return others.organisationId === undefined ? rows : { AND: [rows, others] };
  };
  const expired = async (table: string, cutoff: Date) => ({
    AND: [await live(table), { createdAt: { lt: cutoff } }],
  });
  return {
    async countLive(table) {
      if (table === "notes") return db.note.count({ where: await live(table) });
      if (table === "note_sections")
        return db.noteSection.count({ where: await live(table) });
      throw new Error(`no retention store for table ${table}`);
    },
    async countExpired(table, cutoff) {
      if (table === "notes")
        return db.note.count({ where: await expired(table, cutoff) });
      if (table === "note_sections")
        return db.noteSection.count({ where: await expired(table, cutoff) });
      throw new Error(`no retention store for table ${table}`);
    },
    async redactExpired(entry, cutoff, at) {
      const change = {
        where: await expired(entry.table, cutoff),
        data: { ...redactedValues(entry.personalColumns), redactedAt: at },
      };
      if (entry.table === "notes")
        return (await db.note.updateMany(change)).count;
      if (entry.table === "note_sections")
        return (await db.noteSection.updateMany(change)).count;
      throw new Error(`no retention store for table ${entry.table}`);
    },
  };
}

const { countLive, countExpired } = retentionStore(
  accessRegistry,
  async () => ({}),
);

/** Counts over every organisation, closed ones too. It cannot redact: the job takes `retentionStore()`. */
export const prismaRetentionStore: Pick<
  RetentionStore,
  "countLive" | "countExpired"
> = { countLive, countExpired };

export async function heartbeatJob(now: Date): Promise<JobOutcome> {
  return runHeartbeat(now, {
    readStates: () =>
      db.jobRun.findMany({
        select: {
          name: true,
          lastSuccessAt: true,
          lastRunAt: true,
          lastStatus: true,
        },
      }),
    markPending: async (names, at) => {
      // skipDuplicates: a job that finishes its first run right now keeps its row.
      await db.jobRun.createMany({
        data: names.map((name) => ({
          name,
          lastRunAt: at,
          lastStatus: PENDING_STATUS,
        })),
        skipDuplicates: true,
      });
    },
    reportMissed: (job, summary) =>
      reportOps({ ...jobCheck(job.name), state: "failing", summary }),
  });
}

export const JOBS: Record<string, (now: Date) => Promise<JobOutcome>> = {
  retention: (now) => runRetention(retentionStore(), process.env, now),
  "access-reconcile": accessReconcileJob,
  "access-purge": accessPurgeJob,
  "brain-follow": brainFollowJob,
  heartbeat: heartbeatJob,
};

export function realJobDeps(): JobDeps {
  return {
    log: (line) => console.log(line),
    report: (result) => reportJobRun(result),
    now: () => new Date(),
    async record(result: JobResult, at: Date) {
      const success = result.status === "complete" ? { lastSuccessAt: at } : {};
      await db.jobRun.upsert({
        where: { name: result.name },
        create: {
          name: result.name,
          lastRunAt: at,
          lastStatus: result.status,
          ...success,
        },
        update: { lastRunAt: at, lastStatus: result.status, ...success },
      });
    },
  };
}
