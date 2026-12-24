import { Client } from "pg";

import {
  fromPg,
  type RunInTransaction,
} from "@/lib/platform-client/core/access-list";

/**
 * A process that dies before its nth statement, for tests/db/access-crash.db.test.ts.
 *
 * What a killed process is to Postgres: the socket is gone and no ROLLBACK ever
 * comes. BEGIN and COMMIT count as statements, so every gap is hit, also the one
 * between two transactions. A dead process does nothing any more: whatever its
 * code still tries fails.
 */
export class ProcessDied extends Error {}

export function dyingProcess(connectionString: string, dieBefore: number) {
  let statements = 0;
  let dead = false;
  const transaction: RunInTransaction = async (work) => {
    if (dead) throw new ProcessDied();
    const client = new Client({ connectionString });
    client.on("error", () => undefined);
    await client.connect();
    const send = async (text: string, params: unknown[] = []) => {
      if (dead) throw new ProcessDied();
      statements += 1;
      if (statements === dieBefore) {
        dead = true;
        (
          client as unknown as { connection: { stream: { destroy(): void } } }
        ).connection.stream.destroy();
        throw new ProcessDied();
      }
      return client.query(text, params);
    };
    try {
      await send("BEGIN");
      const result = await work(fromPg({ query: send }));
      await send("COMMIT");
      return result;
    } catch (error) {
      if (!dead) await client.query("ROLLBACK");
      throw error;
    } finally {
      if (!dead) await client.end();
    }
  };
  return { transaction, statements: () => statements, dead: () => dead };
}
