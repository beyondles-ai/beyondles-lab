/**
 * Fixture of tests/unit/worker-entry.test.ts and
 * tests/db/jobs-wait-column.db.test.ts: the access jobs in a process of their
 * own, outside Next. A Lab with a worker copies the way, started with
 * `tsx --tsconfig scripts/tsconfig.json <entry>`.
 *
 * Every run goes through `runJob`: a job called past it writes no heartbeat and
 * reports to nobody. This entry takes one look and ends; a worker takes the
 * same look in its loop and hands the last `now` in as the next `since`.
 *
 *   <entry> [name]    what fell due in the last day, or that one job of it
 */
import { db } from "@/lib/db";
import { ACCESS_JOBS, dueAccessJobs } from "@/server/jobs/access-jobs";
import { realJobDeps } from "@/server/jobs/jobs";
import { runJob } from "@/server/jobs/run-job";

const DAY_MS = 86_400_000;

async function main(only: string | undefined): Promise<void> {
  if (only !== undefined && !ACCESS_JOBS.some(({ name }) => name === only))
    throw new Error(`no access job ${only}`);
  const deps = realJobDeps();
  const now = deps.now();
  for (const plan of dueAccessJobs(new Date(now.getTime() - DAY_MS), now)) {
    if (only !== undefined && plan.name !== only) continue;
    const { status } = await runJob(plan.name, () => plan.run(now), deps);
    if (status !== "complete") process.exitCode = 1;
  }
}

if (process.env.TSX_ENTRY_LOAD_CHECK === "1") {
  console.log("tsx-entry-loaded tests/fixtures/tsx-entry/worker-entry.ts");
} else {
  void main(process.argv[2])
    .catch((error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    })
    .finally(() => db.$disconnect());
}
