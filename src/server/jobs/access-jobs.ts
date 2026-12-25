import { brainFollowJob } from "@/lib/access/brain-follow";
import { accessPurgeJob } from "@/server/jobs/access-purge";
import { accessReconcileJob } from "@/server/jobs/access-reconcile";
import { realJobDeps } from "@/server/jobs/jobs";
import { runJob, type JobDeps, type JobOutcome } from "@/server/jobs/run-job";

/**
 * The nightly jobs of the access lists for a Lab with a worker (Dev #453). A
 * Lab chooses ONE way to start them:
 *
 *  - the cron of the host: ops/cron/access-nightly.sh (this template),
 *  - a queue with schedules, for example pg-boss: `registerAccessJobs`,
 *  - a process of its own with a loop: `dueAccessJobs`, each run through `runJob`.
 *
 * Every way goes through the job frame, so the heartbeat and the reporting desk
 * know each run. The deliverer of the access events is not on this list: it
 * runs all day in the web process (src/instrumentation.ts), not once a night.
 */
export interface AccessJobPlan {
  name: "access-reconcile" | "access-purge" | "brain-follow";
  /** Once a night, `<minute> <hour> * * *`, in UTC. */
  cron: string;
  /** Under this key a queue keeps one schedule, however often a worker starts. */
  key: string;
  run: (now: Date) => Promise<JobOutcome>;
}

/**
 * In the order of the night: first the keys are right, then things go for good,
 * then The Brain forgets them too.
 */
export const ACCESS_JOBS: readonly AccessJobPlan[] = [
  {
    name: "access-reconcile",
    cron: "41 1 * * *",
    key: "access-reconcile-cron",
    run: accessReconcileJob,
  },
  {
    name: "access-purge",
    cron: "11 2 * * *",
    key: "access-purge-cron",
    run: accessPurgeJob,
  },
  {
    name: "brain-follow",
    cron: "41 2 * * *",
    key: "brain-follow-cron",
    run: brainFollowJob,
  },
];

/** Only what is needed of a queue, so the template needs no pg-boss. */
export interface QueueLike {
  createQueue(name: string): Promise<unknown>;
  schedule(
    name: string,
    cron: string,
    data?: unknown,
    options?: object,
  ): Promise<unknown>;
  work(name: string, handler: () => Promise<unknown>): Promise<unknown>;
}

/**
 * A run over all organisations may take longer than the quarter of an hour
 * after which pg-boss takes a job for dead and starts it a second time. And no
 * second try: a failed run is reported, the next night is the next try.
 */
const ONE_LONG_RUN = { retryLimit: 0, expireInSeconds: 2 * 60 * 60 };

/** Queue and schedule are kept by their names in the queue itself, a worker is not: which ones run here. */
const working = new WeakMap<QueueLike, Map<string, Promise<unknown>>>();

/**
 * Hands every plan to the queue of the Lab, at the start of its worker. It
 * throws when the queue refuses, and may be called again: nothing is there twice.
 *
 * A run that fails is written to `job_runs` and reported by the job frame. The
 * handler ends well all the same, so the queue tells nobody a second time.
 */
export async function registerAccessJobs(
  queue: QueueLike,
  deps: JobDeps = realJobDeps(),
): Promise<void> {
  const workers = working.get(queue) ?? new Map<string, Promise<unknown>>();
  working.set(queue, workers);
  for (const { name, cron, key, run } of ACCESS_JOBS) {
    await queue.createQueue(name);
    await queue.schedule(name, cron, undefined, {
      key,
      tz: "UTC",
      ...ONE_LONG_RUN,
    });
    let worker = workers.get(name);
    if (worker === undefined) {
      worker = queue.work(name, async () => {
        await runJob(name, () => run(deps.now()), deps);
      });
      workers.set(name, worker);
    }
    try {
      await worker;
    } catch (error) {
      workers.delete(name);
      throw error;
    }
  }
}

const DAY_MS = 86_400_000;

/** The last moment a plan was due, up to and with `now`. All times are UTC, so no clock change touches them. */
function lastDue({ name, cron }: AccessJobPlan, now: number): number {
  const [, minute, hour] = /^(\d{1,2}) (\d{1,2}) \* \* \*$/.exec(cron) ?? [];
  if (minute === undefined || hour === undefined)
    throw new Error(`${name} is not a nightly job: ${cron}`);
  const inTheDay = (Number(hour) * 60 + Number(minute)) * 60_000;
  const today = Math.floor(now / DAY_MS) * DAY_MS + inTheDay;
  return today <= now ? today : today - DAY_MS;
}

/**
 * For a process of its own: which plans fell due after `since`, up to and with
 * `now`. Hand in the `now` of the last look as the next `since`, then none is
 * left out and none comes twice. After a long sleep each plan comes once.
 */
export function dueAccessJobs(since: Date, now: Date): AccessJobPlan[] {
  return ACCESS_JOBS.filter(
    (plan) => lastDue(plan, now.getTime()) > since.getTime(),
  );
}
