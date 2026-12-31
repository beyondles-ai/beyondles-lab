import { Pool } from "pg";

import {
  fromPg,
  type RunInTransaction,
} from "@/lib/platform-client/core/access-list";

/** What the measurements share: the clock, the database guard and a platform that answers after a fixed time. */
export interface Line {
  what: string;
  mean: number;
  p95: number;
  errors: number;
  /** Milliseconds of contract 22.3. Left out: written down, held to nothing. */
  budget?: number;
  /** The way the query took, how many ids the short list held, how many calls went to the platform. */
  note?: string;
}

/** One call to the platform on the same host, as a rule of thumb. The real time is the platform's own budget. */
export const PLATFORM_MS = 10;
export const REPEAT = 40;

export function database(): Pool {
  const connectionString = process.env.DATABASE_URL ?? "";
  if (connectionString === "") throw new Error("DATABASE_URL is not set.");
  return new Pool({ connectionString, max: 25 });
}

/** Writes a hundred thousand rows: only ever where the name of the database says so. */
export async function assertPerfDatabase(pool: Pool): Promise<string> {
  const { rows } = await pool.query<{ name: string }>(
    "SELECT current_database() AS name",
  );
  const name = rows[0]?.name ?? "";
  if (!name.includes("_h1"))
    throw new Error(
      `The database "${name}" has no "_h1" in its name. Nothing was written.`,
    );
  return name;
}

export function transactionsOf(pool: Pool): RunInTransaction {
  return async (work) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await work(fromPg(client));
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  };
}

export function summary(took: readonly number[]): {
  mean: number;
  p95: number;
} {
  const sorted = [...took].sort((a, b) => a - b);
  return {
    mean:
      sorted.reduce((sum, one) => sum + one, 0) / Math.max(1, sorted.length),
    p95: sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] ?? 0,
  };
}

/** Three rounds to warm up, then `times` that count. An error counts as an error, never as a fast answer. */
export async function timed(
  what: string,
  work: (turn: number) => Promise<unknown>,
  more: Partial<Line> & { times?: number } = {},
): Promise<Line> {
  const { times = REPEAT, ...rest } = more;
  for (let turn = 0; turn < 3; turn += 1) await work(-1 - turn);
  const took: number[] = [];
  let errors = 0;
  for (let turn = 0; turn < times; turn += 1) {
    const start = performance.now();
    try {
      await work(turn);
      took.push(performance.now() - start);
    } catch {
      errors += 1;
    }
  }
  return { what, ...summary(took), errors, ...rest };
}

/** The platform at the network: names, members, events, messages. Counts what it was asked. */
export function playedPlatform(): { fetch: typeof fetch; asked: () => number } {
  let asked = 0;
  const answer = async (
    address: string | URL | Request,
    init: RequestInit = {},
  ): Promise<Response> => {
    asked += 1;
    await new Promise((resolve) => setTimeout(resolve, PLATFORM_MS));
    const { pathname, searchParams } = new URL(String(address));
    const body =
      typeof init.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : {};
    const good = (data: unknown) => Response.json({ success: true, data });
    if (pathname.endsWith("/principals/check")) {
      return good({
        results: (body.principals as string[]).map((principal) => ({
          principal,
          ok: true,
          label: `Name of ${principal.slice(-6)}`,
          hasProduct: true,
        })),
      });
    }
    if (pathname.endsWith("/principals/members"))
      return good({
        principal: searchParams.get("principal"),
        userIds: [],
        truncated: false,
      });
    if (pathname.endsWith("/events"))
      return good({
        accepted: (body.events as { id: string }[]).map(({ id }) => id),
        rejected: [],
      });
    if (pathname === "/api/v1/notify")
      return good({ id: "n", state: "planned", deduplicated: false });
    if (pathname.endsWith("/requests")) return good({ requests: [] });
    return Response.json(
      { success: false, error: { code: "NOT_FOUND", message: "nothing" } },
      { status: 404 },
    );
  };
  return { fetch: answer as typeof fetch, asked: () => asked };
}
