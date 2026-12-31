import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  AccessRegistry,
  SqlExecutor,
} from "@/lib/platform-client/core/access-list";

vi.mock("server-only", () => ({}));

/**
 * The writes close while a job is at work (Dev #453, contract 24x.4): it asks
 * again before every unit, writes nothing more, says "waiting", and the next run
 * finishes. The database is a function here; the same on real rows:
 * tests/db/brain-marks.db.test.ts, jobs-wait.db.test.ts and notes.db.test.ts.
 */
const h = vi.hoisted(() => ({
  closed: new Set<string>(),
  /** Organisations with a rehearsal and no completed final run. */
  begun: [] as string[],
  /** The statements that reached the database. */
  statements: [] as string[],
  onStatement: (_text: string): unknown[] => [],
  drift: [] as number[],
}));
const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

vi.mock("@/lib/db", () => ({
  db: {
    accessMigration: {
      findMany: async () => h.begun.map((organisationId) => ({ organisationId })),
      findUnique: async () => null,
    },
  },
}));
vi.mock("@/lib/access/maintenance", async () => {
  const { ServiceError } = await import("@/lib/service-errors");
  const writesClosed = async (id: string) => h.closed.has(id.toLowerCase());
  return {
    writesClosed,
    assertWritesOpen: async (id: string) => {
      if (await writesClosed(id)) throw new ServiceError("maintenance", "x");
    },
  };
});
vi.mock("@/lib/access/jobs-wait", async (original) => ({
  ...(await original<typeof import("@/lib/access/jobs-wait")>()),
  closedOrganisationIds: async () => [...h.closed],
}));
vi.mock("@/lib/access/executor", () => ({
  withAccessTx: async (work: (sql: SqlExecutor) => Promise<unknown>) =>
    work({
      query: async <R>(text: string) => {
        h.statements.push(text);
        return h.onStatement(text) as R[];
      },
    }),
}));
vi.mock("@/server/access/health", () => ({
  recordKeysDrift: async (count: number) => void h.drift.push(count),
}));

import { asksBeforeOutside } from "@/lib/access/jobs-wait";
import { accessRegistry } from "@/lib/access/registry";
import { accessPurgeJob } from "@/server/jobs/access-purge";
import { accessReconcileJob } from "@/server/jobs/access-reconcile";
import { reportJobRun } from "@/server/jobs/alert";
import { runJob } from "@/server/jobs/run-job";

beforeEach(() => {
  h.closed.clear();
  h.begun = [];
  h.statements = [];
  h.onStatement = () => [];
  h.drift = [];
});

describe("an erasing with a step outside", () => {
  const ref = (id: string) => ({ type: "note", id, organisationId: ORG });
  const withOutside = (ran: string[]): AccessRegistry => ({
    ...accessRegistry,
    types: {
      ...accessRegistry.types,
      note: {
        ...accessRegistry.types.note,
        outsideErase: {
          begin: async () => undefined,
          run: async ({ id }) => {
            ran.push(id);
            // The first part takes its time, and the writes close.
            if (id === "n1") h.closed.add(ORG);
            return "done";
          },
        },
      },
    },
  });

  it("every part asks before it starts: the next one is not touched, and comes later", async () => {
    const ran: string[] = [];
    const { outsideErase } = asksBeforeOutside(withOutside(ran)).types.note;
    expect(await outsideErase?.run(ref("n1"))).toBe("done");
    expect(await outsideErase?.run(ref("n2"))).toEqual({ later: "PAUSED" });
    expect(ran).toEqual(["n1"]);
    h.closed.clear();
    expect(await outsideErase?.run(ref("n2"))).toBe("done");
  });

  it("without such a type the registry stays the same object", () => {
    expect(asksBeforeOutside(accessRegistry)).toBe(accessRegistry);
  });
});

describe("access-purge", () => {
  const now = new Date("2026-12-28T01:20:00Z");
  /** Two notes are due. `then` happens when their page is read, `rest` answers what comes after it. */
  const twoDue = (then: () => void, rest: () => unknown[]) => {
    h.onStatement = (text) => {
      if (text.includes("SELECT DISTINCT")) return [{ id: ORG }];
      // The marks of a departure are read with the page.
      if (
        text.startsWith("SELECT object_id AS id FROM access_offboarding_items")
      )
        return [];
      if (!text.includes(" AS since,")) return rest();
      if (!text.includes(`FROM "${accessRegistry.types.note.table}"`))
        return [];
      then();
      // Locked by an offboarding, so the job asks who uses them, in a transaction of its own.
      const locked = new Date(now.getTime() - 30 * 86_400_000);
      return ["n1", "n2"].map((id) => ({
        id,
        org: ORG,
        since: now,
        owner: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        locked,
      }));
    };
  };
  const errors = () =>
    vi.mocked(console.error).mock.calls.map((call) => String(call[0]));
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it("the writes close between two transactions: what is due waits, and no line calls it a failure", async () => {
    let late = 0;
    twoDue(
      () => h.closed.add(ORG),
      () => {
        late += 1;
        return [];
      },
    );
    expect(await accessPurgeJob(now)).toEqual({
      counts: { purged: 0, skipped: 0, waiting: 1 },
    });
    expect(late).toBe(0);
    expect(errors()).toEqual([]);
  });

  it("a thing that cannot be erased while the writes are open is still an error of its own", async () => {
    twoDue(
      () => undefined,
      () => {
        throw new Error("the row is broken");
      },
    );
    expect((await accessPurgeJob(now)).counts).toMatchObject({ waiting: 0 });
    // The question about both, and then each of them.
    expect(errors()).toEqual(
      Array(3).fill(expect.stringContaining("ACCESS_PURGE_FAILED")),
    );
  });
});

describe("access-reconcile", () => {
  const now = new Date("2026-12-28T01:41:00Z");
  const tablesRead = () =>
    h.statements
      .map((text) => /FROM "(\w+)"\s+ORDER BY/.exec(text)?.[1])
      .filter((table) => table !== undefined);

  it("open: looks at every type and is complete", async () => {
    expect(await accessReconcileJob(now)).toEqual({
      counts: { checked: 0, repaired: 0, orphans_deleted: 0, owner_problems: 0 },
    });
    expect(tablesRead()).toEqual(
      Object.values(accessRegistry.types).map(({ table }) => table),
    );
    expect(h.drift).toEqual([0]);
  });

  it("the writes close after the first batch: no other statement, it waits, and the next run does it all", async () => {
    h.onStatement = () => {
      h.closed.add(ORG);
      return [];
    };
    expect(await accessReconcileJob(now)).toEqual({
      counts: {
        checked: 0,
        repaired: 0,
        orphans_deleted: 0,
        owner_problems: 0,
        waiting: 1,
      },
    });
    expect(h.statements).toHaveLength(1);
    // Half a night says nothing about the whole: the health answer keeps what it knew.
    expect(h.drift).toEqual([]);

    h.closed.clear();
    h.onStatement = () => [];
    h.statements = [];
    expect((await accessReconcileJob(now)).complete).not.toBe(false);
    expect(tablesRead()).toHaveLength(
      Object.keys(accessRegistry.types).length,
    );
  });

  /** One run through the job frame: its line, and what the reporting desk hears. */
  const throughTheFrame = async () => {
    const lines: string[] = [];
    const states: string[] = [];
    await runJob("access-reconcile", () => accessReconcileJob(now), {
      log: (line) => void lines.push(line),
      record: async () => undefined,
      now: () => now,
      report: (result) =>
        reportJobRun(result, {
          report: async ({ state }) => {
            states.push(state);
            return true;
          },
        }),
    });
    return { lines, states };
  };

  it("closed at the start: it reads nothing, says that it waits, and the desk hears no failure", async () => {
    // During the final run the row of the move is there as well, and not completed.
    h.begun = [ORG];
    h.closed.add(ORG);
    expect(await throughTheFrame()).toEqual({
      lines: ["job=access-reconcile status=complete counts=waiting=1"],
      states: ["ok"],
    });
    expect(h.statements).toEqual([]);
    expect(h.drift).toEqual([]);
  });

  it("a rehearsal without its final run is no pause: that is still reported", async () => {
    h.begun = [ORG];
    expect(await throughTheFrame()).toEqual({
      lines: [
        "job=access-reconcile status=incomplete counts=moving=1 error=migration_open",
      ],
      states: ["failing"],
    });
    expect(h.statements).toEqual([]);
  });
});
