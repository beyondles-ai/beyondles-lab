import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const findUnique = vi.fn();
const executeRaw = vi.fn();
vi.mock("@/lib/db", () => ({
  db: {
    accessMigration: { findUnique: (args: unknown) => findUnique(args) },
    $executeRaw: (strings: TemplateStringsArray, ...values: unknown[]) =>
      executeRaw(strings.join("?"), values),
  },
}));

import {
  assertWritesOpen,
  closeWrites,
  forgetMaintenance,
  openWrites,
  writesClosed,
} from "@/lib/access/maintenance";
import { toApiError, type ServiceError } from "@/lib/service-errors";

/**
 * The maintenance guard (G2): writes are closed only between the start of the
 * FINAL migration run and its end, and a process learns of it within 5 seconds.
 */
const ORG = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const T0 = new Date("2026-12-24T08:00:00Z").getTime();
const closed = { report: { finalRun: { startedAt: "2026-12-24T07:59:00Z" } } };

beforeEach(() => {
  forgetMaintenance();
  findUnique.mockReset();
  executeRaw.mockReset().mockResolvedValue(1);
});

describe("assertWritesOpen", () => {
  it("answers 503 maintenance while the final run holds the writes", async () => {
    findUnique.mockResolvedValue(closed);
    const error = (await assertWritesOpen(ORG, T0).catch(
      (e: unknown) => e,
    )) as ServiceError;
    expect(error.code).toBe("maintenance");
    expect(toApiError(error).status).toBe(503);
  });

  it.each([
    ["no row at all", null],
    [
      "a rehearsal",
      {
        report: {
          last: { mode: "rehearsal", startedAt: "2026-12-24T07:59:00Z" },
        },
      },
    ],
    ["a final run that was taken back", { report: {} }],
    ["a report that is no object", { report: null }],
  ])("lets writes through: %s", async (_name, row) => {
    findUnique.mockResolvedValue(row);
    await expect(assertWritesOpen(ORG, T0)).resolves.toBeUndefined();
  });

  it("stays closed after a completed run until somebody opens the writes", async () => {
    findUnique.mockResolvedValue({
      report: { ...closed.report, last: { completed: true } },
    });
    expect(await writesClosed(ORG, T0)).toBe(true);
  });

  it("asks the database at most every 5 seconds, per organisation", async () => {
    findUnique.mockResolvedValue(null);
    await assertWritesOpen(ORG, T0);
    await assertWritesOpen(ORG.toUpperCase(), T0 + 4_999);
    expect(findUnique).toHaveBeenCalledTimes(1);
    await assertWritesOpen(OTHER, T0);
    expect(findUnique).toHaveBeenCalledTimes(2);

    findUnique.mockResolvedValue(closed);
    await expect(assertWritesOpen(ORG, T0 + 5_000)).rejects.toMatchObject({
      code: "maintenance",
    });
  });

  it("opens again within 5 seconds as well", async () => {
    findUnique.mockResolvedValue(closed);
    expect(await writesClosed(ORG, T0)).toBe(true);
    findUnique.mockResolvedValue({ report: {} });
    expect(await writesClosed(ORG, T0 + 5_000)).toBe(false);
  });

  it("never takes a database that does not answer for open", async () => {
    findUnique.mockRejectedValue(new Error("connection refused"));
    await expect(assertWritesOpen(ORG, T0)).rejects.toThrow(
      "connection refused",
    );
    findUnique.mockResolvedValue(null);
    await expect(assertWritesOpen(ORG, T0 + 1)).resolves.toBeUndefined();
  });

  it("looks the organisation up in the spelling the table holds", async () => {
    findUnique.mockResolvedValue(null);
    await assertWritesOpen(ORG.toUpperCase(), T0);
    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organisationId: ORG } }),
    );
  });
});

describe("closing and opening", () => {
  it("waits until every process has seen it before the final run starts", async () => {
    const wait = vi.fn().mockResolvedValue(undefined);
    await closeWrites(ORG, { wait });
    expect(executeRaw).toHaveBeenCalledTimes(1);
    expect(executeRaw.mock.calls[0][0]).toContain("finalRun");
    expect(wait).toHaveBeenCalledWith(10_000);
  });

  it("counts in this process at once", async () => {
    findUnique.mockResolvedValue(null);
    expect(await writesClosed(ORG)).toBe(false);
    findUnique.mockResolvedValue(closed);
    await closeWrites(ORG, { wait: async () => {} });
    expect(await writesClosed(ORG)).toBe(true);
    findUnique.mockResolvedValue({ report: {} });
    await openWrites(ORG);
    expect(await writesClosed(ORG)).toBe(false);
  });
});
