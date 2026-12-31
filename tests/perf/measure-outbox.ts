import type { Pool } from "pg";

import { accessRegistry } from "@/lib/access/registry";
import {
  createAccessPlatformClient,
  deliverAccessEvents,
  writeAccess,
  type CheckedPrincipals,
  type RunInTransaction,
} from "@/lib/platform-client/core/access-list";

import { seedId } from "../access-kit/seed";
import { playedPlatform, type Line } from "./bench";
import { PERF_ORG, askers } from "./people";

/** 1,000 shares, one after the other, and then their delivery: audit log, one message each, done. */
export const EVENTS = 1_000;

export async function measureOutbox(
  run: RunInTransaction,
  pool: Pool,
): Promise<Line[]> {
  const { many, usual } = await askers();
  const guest = `user:${usual.caller.personUserId}`;
  const checked: CheckedPrincipals = new Map([
    [guest, { ok: true, label: "A guest", hasProduct: true } as never],
  ]);
  await pool.query("DELETE FROM access_events WHERE organisation_id = $1", [
    PERF_ORG,
  ]);

  const start = performance.now();
  // Every fiftieth note belongs to somebody else.
  const numbers = Array.from({ length: EVENTS * 2 }, (_, n) => 20_000 + n)
    .filter((n) => n % 50 !== 0)
    .slice(0, EVENTS);
  for (const n of numbers) {
    const ref = {
      type: "note",
      id: seedId("thing", n),
      organisationId: PERF_ORG,
    };
    const { rows } = await pool.query<{ v: number }>(
      `SELECT "accessVersion" AS v FROM notes WHERE id = $1`,
      [ref.id],
    );
    const result = await run((sql) =>
      writeAccess(sql, accessRegistry, {
        ref,
        caller: many.caller,
        op: "patch",
        checked,
        patch: {
          expectedVersion: rows[0]!.v,
          set: [{ principal: guest, level: "see" }],
        },
      }),
    );
    if (!result.ok) throw new Error(`The share was refused: ${result.code}`);
  }
  const shared = performance.now() - start;

  const platform = playedPlatform();
  const client = createAccessPlatformClient({
    baseUrl: "http://platform.test",
    apiKey: "perf",
    product: "examplelab",
    fetch: platform.fetch,
  });
  const from = performance.now();
  let delivered = 0;
  let failed = 0;
  for (let more = true; more;) {
    const round = await deliverAccessEvents({
      transaction: run,
      registry: accessRegistry,
      platform: client,
      log: () => undefined,
      notices: {
        productName: "ExampleLab",
        callerOf: async () => usual.caller,
        link: () => null,
      },
    });
    delivered += round.delivered;
    failed += round.failed;
    more = round.remaining;
  }
  const took = performance.now() - from;
  const { rows } = await pool.query<{ open: number }>(
    "SELECT count(*)::int AS open FROM access_events WHERE organisation_id = $1 AND delivered_at IS NULL",
    [PERF_ORG],
  );
  return [
    {
      what: `${EVENTS} shares written, each in its own transaction (mean of one)`,
      mean: shared / EVENTS,
      p95: shared / EVENTS,
      errors: 0,
    },
    {
      what: `${delivered} events delivered, one run`,
      mean: took,
      p95: took,
      errors: failed + rows[0]!.open,
      budget: 60_000,
      note: `${platform.asked()} calls to the platform`,
    },
  ];
}
