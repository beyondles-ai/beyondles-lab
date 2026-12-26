import type { SqlExecutor } from "@/lib/platform-client/core/access-list";

/**
 * What waits for the commit of a transaction. The hooks of the registry run
 * INSIDE the transaction and may not wait for another service there; they put
 * the step here, and `withAccessTx` runs it once the write stands. After a
 * rollback nothing runs.
 *
 * No database and no `server-only` here: the registry loads this file, and
 * scripts load the registry.
 */
export type AfterCommit = Map<string, () => Promise<void>>;

const waiting = new WeakMap<SqlExecutor, AfterCommit>();

/** For `withAccessTx`: the steps of this transaction. */
export function collectAfterCommit(sql: SqlExecutor): AfterCommit {
  const steps: AfterCommit = new Map();
  waiting.set(sql, steps);
  return steps;
}

/**
 * Runs `step` after the commit; a second step with the same key takes the
 * place of the first. `false` = this transaction is not one of
 * `withAccessTx` (a migration script), so nothing will run.
 */
export function afterCommit(
  sql: SqlExecutor,
  key: string,
  step: () => Promise<void>,
): boolean {
  const steps = waiting.get(sql);
  steps?.set(key, step);
  return steps !== undefined;
}

/** Never throws: the write stands, what follows it may fail but never undo it. */
export async function runAfterCommit(steps: AfterCommit): Promise<void> {
  for (const [key, step] of steps) {
    try {
      await step();
    } catch (error) {
      console.error(
        `[access] after_commit=failed step=${key} reason=${error instanceof Error ? error.name : "unknown"}`,
      );
    }
  }
}
