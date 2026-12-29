import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The nightly job asks who uses a thing of a person who left before it erases it
 * (Dev #453). The package asks and decides; the job has to hand it the client, or
 * everything another product works with would wait for ever. On real rows:
 * tests/db/person-erased-products.db.test.ts.
 */
const h = vi.hoisted(() => ({
  products: undefined as object | undefined,
  given: [] as { products: unknown }[],
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/access/maintenance", () => ({
  writesClosed: async () => false,
  assertWritesOpen: async () => undefined,
}));
vi.mock("@/lib/access/executor", () => ({
  withAccessTx: async (work: (sql: object) => Promise<unknown>) =>
    work({ query: async () => [{ id: "one" }] }),
}));
vi.mock("@/server/access/sources", () => ({
  accessLog: () => undefined,
  pendingSources: {
    get products() {
      return h.products;
    },
  },
}));
vi.mock("@/lib/platform-client/core/access-list", async (original) => ({
  ...(await original<
    typeof import("@/lib/platform-client/core/access-list")
  >()),
  purgeDue: async (input: { products: unknown }) => {
    h.given.push(input);
    return { purged: 0, skipped: [] };
  },
}));

import { accessPurgeJob } from "@/server/jobs/access-purge";

beforeEach(() => {
  h.given = [];
});

describe("access-purge", () => {
  it("asks the products the deletion of a person asks", async () => {
    h.products = { thingsSummary: vi.fn() };
    await accessPurgeJob(new Date());
    expect(h.given.map(({ products }) => products)).toEqual([h.products]);
  });

  it("says so when it can ask nobody", async () => {
    h.products = undefined;
    await accessPurgeJob(new Date());
    expect(h.given.map(({ products }) => products)).toEqual([null]);
  });
});
