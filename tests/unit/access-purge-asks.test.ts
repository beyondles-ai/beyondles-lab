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
  waitsFor?: string[];
};
const h = vi.hoisted(() => ({
  products: null as unknown,
  given: [] as { products: unknown }[],
  organisations: ["one"],
  nights: [] as unknown[],
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/access/maintenance", () => ({
  writesClosed: async () => false,
  assertWritesOpen: async () => undefined,
}));
vi.mock("@/lib/access/executor", () => ({
  withAccessTx: async (work: (sql: object) => Promise<unknown>) =>
    work({ query: async () => h.organisations.map((id) => ({ id })) }),
}));
vi.mock("@/server/access/sources", () => ({
  accessLog: () => undefined,
  otherProducts: () => h.products,
}));
vi.mock("@/lib/platform-client/core/access-list", async (original) => ({
  ...(await original<
    typeof import("@/lib/platform-client/core/access-list")
  >()),
  purgeDue: async (input: { products: unknown }) => {
    h.given.push(input);
    return h.nights.shift() ?? { purged: 0, skipped: [] };
  },
}));

import { NO_OTHER_PRODUCTS } from "@/lib/platform-client/core/access-list";
import { accessPurgeJob } from "@/server/jobs/access-purge";

beforeEach(() => {
  h.given = [];
  h.nights = [];
  h.organisations = ["one"];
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
});
