import type { Pool } from "pg";

import { accessRegistry } from "@/lib/access/registry";
import {
  createAccessPlatformClient,
  type RunInTransaction,
} from "@/lib/platform-client/core/access-list";
import { createAccessRoutes } from "@/lib/platform-client/next/access-routes";

import { SEED_PEOPLE, seedId } from "../access-kit/seed";
import { playedPlatform, timed, type Line } from "./bench";
import { PERF_ORG, askers } from "./people";

/**
 * The share dialog through the real handlers: opening it and saving one
 * entry, on a note with 20 entries and on one with 5,000. The person is signed
 * in already, and the platform answers names after PLATFORM_MS.
 */
const BIG = seedId("thing", 1);
const SMALL = seedId("thing", 7);

export async function measureDialog(
  run: RunInTransaction,
  pool: Pool,
): Promise<Line[]> {
  const { many } = await askers();
  const platform = playedPlatform();
  const routes = createAccessRoutes({
    registry: accessRegistry,
    transaction: run,
    platform: createAccessPlatformClient({
      baseUrl: "http://platform.test",
      apiKey: "perf",
      product: "examplelab",
      fetch: platform.fetch,
    }),
    caller: async () => many.caller,
    userToken: async () => "perf",
    linkSecret: "a-secret-of-the-measurement-0123456789",
    // A person saves 60 times a minute at most. The measurement is not about that limit.
    limiter: { take: () => ({ ok: true }) },
    log: () => undefined,
  });
  const call = async (method: "GET" | "PUT", id: string, body?: unknown) => {
    const response = await routes.all[method](
      new Request(`http://lab.test/api/access/note/${id}`, {
        method,
        headers: { "sec-fetch-site": "same-origin" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      { params: Promise.resolve({ path: ["note", id] }) },
    );
    const answer = (await response.json()) as { data?: { version?: number } };
    if (response.status !== 200)
      throw new Error(`${method} answered ${response.status}`);
    return answer.data ?? {};
  };
  const versionOf = async (id: string) =>
    (
      await pool.query<{ v: number }>(
        `SELECT "accessVersion" AS v FROM notes WHERE id = $1`,
        [id],
      )
    ).rows[0]!.v;
  const entriesOf = async (id: string) =>
    (
      await pool.query<{ principal: string }>(
        `SELECT principal FROM access_entries WHERE organisation_id = $1 AND object_id = $2 ORDER BY principal`,
        [PERF_ORG, id],
      )
    ).rows;

  // The seed gives this note no entry: twenty people get in, the way a person does it.
  const twenty = Array.from({ length: 20 }, (_, n) => ({
    principal: `user:5eed0005-0000-4000-8000-${String(n + 1).padStart(12, "0")}`,
    level: "see",
  }));
  if ((await entriesOf(SMALL)).length === 0)
    await call("PUT", SMALL, {
      expectedVersion: await versionOf(SMALL),
      set: twenty,
    });

  const lines: Line[] = [];
  for (const [id, size, budget] of [
    [SMALL, "20 entries", 300],
    [BIG, "5,000 entries", 800],
  ] as const) {
    const count = (await entriesOf(id)).length;
    const before = platform.asked();
    await call("GET", id);
    const calls = platform.asked() - before;
    lines.push(
      await timed(`GET dialog, ${size}`, () => call("GET", id), {
        budget,
        note: `${count} entries, ${calls} calls to the platform`,
      }),
    );

    const one = (await entriesOf(id)).find(
      ({ principal }) =>
        principal.startsWith("user:") &&
        principal !== `user:${SEED_PEOPLE.many}`,
    )!.principal;
    let version = await versionOf(id);
    let level = "use";
    const save = async () => {
      await call("PUT", id, {
        expectedVersion: version,
        set: [{ principal: one, level }],
      });
      version += 1;
      level = level === "use" ? "see" : "use";
    };
    const from = platform.asked();
    await save();
    const saved = platform.asked() - from;
    lines.push(
      await timed(`PUT one entry, ${size} present`, save, {
        budget,
        note: `${saved} calls to the platform`,
      }),
    );
  }
  return lines;
}
