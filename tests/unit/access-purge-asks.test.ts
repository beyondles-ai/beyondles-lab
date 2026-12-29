import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The nightly job asks who uses a thing of a person who left before it erases it
 * (Dev #453). The package asks and decides; the job has to hand it the client, or
 * everything another product works with would wait for ever. On real rows:
 * tests/db/person-erased-products.db.test.ts.
 */
type Night = {
  purged: number;
  skipped: object[];
  handedOn?: object[];
  later?: number;
  overdue?: number;
  waitsFor?: string[];
};
const h = vi.hoisted(() => ({
  products: null as unknown,
  given: [] as { products: unknown }[],
  organisations: ["one"],
  nights: [] as unknown[],
  closed: new Set<string>(),
  lines: [] as { level: string; code: string; detail?: unknown }[],
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/access/maintenance", () => ({
  writesClosed: async (organisationId: string) => h.closed.has(organisationId),
  assertWritesOpen: async () => undefined,
}));
vi.mock("@/lib/access/executor", () => ({
  withAccessTx: async (work: (sql: object) => Promise<unknown>) =>
    work({ query: async () => h.organisations.map((id) => ({ id })) }),
}));
vi.mock("@/server/access/sources", () => ({
  accessLog: (entry: (typeof h.lines)[number]) => void h.lines.push(entry),
  otherProducts: () => h.products,
}));
vi.mock("@/lib/platform-client/core/access-list", async (original) => ({
  ...(await original<
    typeof import("@/lib/platform-client/core/access-list")
  >()),
  purgeDue: async (input: { products: unknown }) => {
    h.given.push(input);
    const night = h.nights.shift() ?? { purged: 0, skipped: [] };
    if (night instanceof Error) throw night;
    return night;
  },
}));

import { NO_OTHER_PRODUCTS } from "@/lib/platform-client/core/access-list";
import { accessPurgeJob } from "@/server/jobs/access-purge";

beforeEach(() => {
  h.given = [];
  h.nights = [];
  h.organisations = ["one"];
  h.closed.clear();
  h.lines = [];
});

describe("access-purge", () => {
  it.each([
    ["asks the products the deletion of a person asks", { thingsSummary: 1 }],
    ["says so when it can ask nobody", null],
    ["says that no other product can use a thing here", NO_OTHER_PRODUCTS],
  ])("%s", async (_what, products) => {
    h.products = products;
    await accessPurgeJob(new Date());
    expect(h.given.map((input) => input.products)).toEqual([products]);
  });

  it("counts what it handed on, over all organisations, and says nothing where there was nothing", async () => {
    expect((await accessPurgeJob(new Date())).counts).toEqual({
      purged: 0,
      skipped: 0,
      waiting: 0,
    });
    h.organisations = ["one", "two"];
    const nights: Night[] = [
      { purged: 1, skipped: [], handedOn: [{}, {}] },
      {
        purged: 0,
        skipped: [{}],
        handedOn: [{}],
        later: 1,
        waitsFor: ["horaizon"],
      },
    ];
    h.nights = nights;
    expect((await accessPurgeJob(new Date())).counts).toEqual({
      purged: 1,
      skipped: 1,
      waiting: 0,
      handedOn: 3,
      later: 1,
    });
  });

  it("what is overdue makes the run incomplete, so the desk writes to somebody. What waits its first nights does not", async () => {
    h.organisations = ["one", "two", "three"];
    const waits: Night = { purged: 0, skipped: [], later: 1, waitsFor: ["x"] };
    h.nights = [waits, waits, { purged: 1, skipped: [] }];
    expect(await accessPurgeJob(new Date())).toEqual({
      counts: { purged: 1, skipped: 0, waiting: 0, later: 2 },
    });
    h.nights = [
      { ...waits, overdue: 1 },
      { purged: 2, skipped: [{}], overdue: 3 },
      { purged: 1, skipped: [] },
    ];
    expect(await accessPurgeJob(new Date())).toEqual({
      counts: { purged: 3, skipped: 1, waiting: 0, later: 1, overdue: 4 },
      complete: false,
      reason: "overdue",
    });
  });

  it("an organisation whose writes are closed waits, and is not overdue", async () => {
    h.closed.add("one");
    h.nights = [{ purged: 0, skipped: [], later: 1, overdue: 1 }];
    expect(await accessPurgeJob(new Date())).toEqual({
      counts: { purged: 0, skipped: 0, waiting: 1, later: 1 },
    });
  });

  it("an error of one organisation does not stop the night of the others, and is reported", async () => {
    h.organisations = ["one", "two", "three"];
    h.nights = [
      { purged: 1, skipped: [] },
      Object.assign(new Error("the row of Anna is broken"), { code: "23514" }),
      { purged: 1, skipped: [], overdue: 1 },
    ];
    expect(await accessPurgeJob(new Date())).toEqual({
      counts: { purged: 2, skipped: 0, waiting: 0, overdue: 1, failed: 1 },
      complete: false,
      reason: "failed",
    });
    expect(h.given).toHaveLength(3);
    // The code, never the text: that may hold what stood in the row.
    expect(h.lines).toEqual([
      expect.objectContaining({
        level: "error",
        code: "ACCESS_PURGE_FAILED",
        detail: { organisationId: "two", error: "23514" },
      }),
    ]);
  });
});
