import { followMarks } from "@/lib/access/brain-follow";
import { MARKS_OF_THINGS } from "@/lib/access/brain-marks";

import { runAccessKit, type AccessKitConfig } from "../access-kit";
import { brainMapProblem, markAfterMove } from "../support/brain-after-move";

/**
 * One command more than the kit has: `open-writes --org <id>`, the last step of
 * the move. A final run that passed leaves the writes of the organisation
 * closed, because the old code may not write any more. The operator opens them
 * with this command when the new code is live and `compare` has passed after
 * `record --as after`. Until then the backup loses nothing a customer did.
 *
 * It refuses before the final run has completed: then the old code still runs,
 * and `restore-owners` is the way back that opens the writes.
 *
 * Before it opens, everything the old code wrote into The Brain for another
 * circle than the list names now gets its mark (../support/brain-after-move.ts).
 * If that does not work the organisation stays closed, and the command says so.
 *
 * After it opened, one run of the follower starts for this organisation (`start`,
 * contract 24z.22 s): until then the old text can be read in the wider brain.
 * What that run does not get done waits for the night, and never closes the
 * writes again or makes the command fail.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** So long the first run takes new marks. The one in its hand still comes to its end. */
const FIRST_RUN_MS = 60_000;

/** Starts the follower for one organisation whose writes have just been opened. */
export type StartFollower = (organisationId: string) => Promise<unknown>;

/** The real one, which run.ts hands in. It is waited for, so the program never ends under a request. */
export async function startFollower(
  organisationId: string,
  signal: AbortSignal = AbortSignal.timeout(FIRST_RUN_MS),
): Promise<void> {
  await followMarks({ organisationId, signal });
}

export type Run = (
  argv: readonly string[],
  config: AccessKitConfig,
  say: (line: string) => void,
) => Promise<number>;

/** The commands of `run`, and this one. */
export async function runWithOpening(
  argv: readonly string[],
  config: AccessKitConfig,
  say: (line: string) => void = (line) => console.log(line),
  run: Run = runAccessKit,
  start?: StartFollower,
): Promise<number> {
  const org = (argv[argv.indexOf("--org") + 1] ?? "").toLowerCase();
  if (argv[0] !== "open-writes") {
    const problem = argv[0] === "migrate" ? brainMapProblem(config) : null;
    if (problem !== null) {
      say(problem);
      return 1;
    }
    const code = await run(argv, config, say);
    const whose =
      argv[0] === "complete"
        ? "<organisation id>, once for each"
        : argv[0] === "migrate" &&
            argv.includes("--final") &&
            !argv.includes("--hold")
          ? org
          : null;
    if (code === 0 && whose !== null)
      say(
        `Every write is refused until you open them. First compare has to pass with the new code, then the platform's row of this Lab has to say access_model = 'lists' and every neighbour has to have read it (docs/ACCESS-LISTS.md, "Moving the data"). Then: npm run access:kit -- open-writes --org ${whose}`,
      );
    return code;
  }
  if (argv.length !== 3 || argv[1] !== "--org" || !UUID.test(org)) {
    say("access-kit open-writes --org <organisation id>");
    return 2;
  }
  if (!(await completed(config, org))) {
    say(
      "This organisation has no completed final run. Nothing was changed. After a run that stopped: restore-owners.",
    );
    return 1;
  }
  const brain = await markAfterMove(config, org);
  say(brain.says);
  if (!brain.ok) return 1;
  await config.maintenance.open(org);
  say("Writes are open. Every process follows within five seconds.");
  if (start !== undefined) await firstRun(config, org, say, start);
  return 0;
}

/** Never throws: the writes are open, and every mark that is left stands in the database. */
async function firstRun(
  config: AccessKitConfig,
  org: string,
  say: (line: string) => void,
  start: StartFollower,
): Promise<void> {
  const nameOf = (error: unknown) =>
    error instanceof Error ? error.name : "unknown";
  say("The Brain: the first run starts now, it takes about a minute at most.");
  try {
    await start(org);
  } catch (error) {
    // Its name alone: a driver error carries parameters, and they are ids.
    say(`The Brain: the first run failed (${nameOf(error)}).`);
  }
  const next = "To go on now: npm run job -- brain-follow";
  try {
    const [left] = await config.transaction(org)((sql) =>
      sql.query<{ waiting: number; refused: number }>(
        `SELECT count(*) FILTER (WHERE parked_reason IS NULL)::int AS waiting,
                count(*) FILTER (WHERE parked_reason IS NOT NULL)::int AS refused
           FROM brain_marks WHERE organisation_id = $1 AND ${MARKS_OF_THINGS}`,
        [org],
      ),
    );
    say(
      left.waiting + left.refused === 0
        ? "The Brain: no mark is waiting."
        : `The Brain: marks still waiting: ${left.waiting}, refused: ${left.refused}. The nightly job goes on with them. ${next}`,
    );
  } catch (error) {
    say(
      `The Brain: the marks that still wait could not be counted (${nameOf(error)}). ${next}`,
    );
  }
}

/** Has a final run of this organisation passed? */
export async function completed(
  config: AccessKitConfig,
  organisationId: string,
): Promise<boolean> {
  const rows = await config.transaction(organisationId)((sql) =>
    sql.query(
      `SELECT 1 FROM access_migration WHERE organisation_id = $1 AND completed_at IS NOT NULL`,
      [organisationId],
    ),
  );
  return rows.length === 1;
}
