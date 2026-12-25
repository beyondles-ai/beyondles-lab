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
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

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
        `Every write is refused until you open them, after compare has passed with the new code: npm run access:kit -- open-writes --org ${whose}`,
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
  return 0;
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
