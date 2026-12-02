import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { TENANT_TABLES } from "@/server/services/platform-export";
import { assertNotRedacted, REDACTED_TEXT, redactedValues } from "@/server/retention/redaction";
import { NO_PERSONAL_DATA, privacyNoteLines, RETENTION_REGISTRY, type RetentionEntry } from "@/server/retention/registry";
import { runRetention, type RetentionStore } from "@/server/retention/retention-job";

const root = path.resolve(__dirname, "..", "..");
const now = new Date("2026-10-07T02:00:00Z");

/**
 * The job is tested on a fixture table, not on the Lab's own registry, so these
 * cases hold in every Lab. The example's own table and its database trigger are
 * tested in tests/unit/example-notes.test.ts.
 */
const FIXTURE: readonly RetentionEntry[] = [
  { table: "items", label: "Items", personalColumns: ["title", "body"], periodSetting: "RETENTION_ITEMS_DAYS", defaultDays: 365 },
];

/** In-memory table that behaves like a retention database trigger. */
function memoryStore(rows: { createdAt: Date; title: string; body: string; redactedAt: Date | null }[]) {
  const store: RetentionStore = {
    countLive: async () => rows.filter((r) => !r.redactedAt).length,
    countExpired: async (_t, cutoff) => rows.filter((r) => r.createdAt < cutoff && !r.redactedAt).length,
    redactExpired: async (entry, cutoff, at) => {
      let n = 0;
      for (const r of rows.filter((x) => x.createdAt < cutoff && !x.redactedAt)) {
        Object.assign(r, redactedValues(entry.personalColumns), { redactedAt: at });
        n += 1;
      }
      return n;
    },
  };
  return { store, rows };
}

const old = (i: number) => ({ createdAt: new Date("2024-01-01"), title: `Passport ${i}`, body: "born 1980-02-03", redactedAt: null });
const fresh = () => ({ createdAt: new Date("2026-10-01"), title: "t", body: "b", redactedAt: null });
const redacted = () => ({ createdAt: new Date("2024-01-01"), title: REDACTED_TEXT, body: "", redactedAt: new Date("2025-01-02") });

describe("retention job", () => {
  it("is a dry run by default: counts, changes nothing", async () => {
    const { store, rows } = memoryStore([old(1), ...Array.from({ length: 19 }, fresh)]);
    const outcome = await runRetention(store, {}, now, FIXTURE);
    expect(outcome).toEqual({ counts: { dry_run: 1, items_live: 20, items_expired: 1 } });
    expect(rows[0].title).toBe("Passport 1");
  });

  it("redacts in a real run, and RETENTION_DRY_RUN=true is NOT a real run", async () => {
    const dry = memoryStore([old(1), ...Array.from({ length: 19 }, fresh)]);
    await runRetention(dry.store, { RETENTION_DRY_RUN: "true" }, now, FIXTURE);
    expect(dry.rows[0].title).toBe("Passport 1");

    const real = memoryStore([old(1), ...Array.from({ length: 19 }, fresh)]);
    const outcome = await runRetention(real.store, { RETENTION_DRY_RUN: "false" }, now, FIXTURE);
    expect(outcome.counts.items_redacted).toBe(1);
    expect(real.rows[0]).toMatchObject({ title: REDACTED_TEXT, body: "", redactedAt: now });
  });

  it("stops as incomplete when one night would touch more than 10 %", async () => {
    const { store, rows } = memoryStore([old(1), old(2), ...Array.from({ length: 8 }, fresh)]);
    const outcome = await runRetention(store, { RETENTION_DRY_RUN: "no" }, now, FIXTURE);
    expect(outcome).toMatchObject({ complete: false, reason: "items_share_exceeded" });
    expect(rows[0].title).toBe("Passport 1");
  });

  it("judges the share against the rows not yet redacted, so the limit does not erode over time", async () => {
    // 95 rows redacted on earlier nights, 5 live rows all past their period:
    // against the whole table that was 5 % and passed, but it is every live row.
    const { store, rows } = memoryStore([...Array.from({ length: 95 }, redacted), old(1), old(2), old(3), old(4), old(5)]);
    const outcome = await runRetention(store, { RETENTION_DRY_RUN: "false" }, now, FIXTURE);
    expect(outcome).toMatchObject({ complete: false, reason: "items_share_exceeded", counts: { items_live: 5, items_expired: 5 } });
    expect(rows[95].title).toBe("Passport 1");
  });

  it("a period typo on a small table with many redacted rows redacts nothing", async () => {
    // RETENTION_ITEMS_DAYS=1 instead of 365: every live row is suddenly "expired".
    // 10 of 209 rows passed the old check (4.8 %) and every live row would be gone for good.
    const { store, rows } = memoryStore([...Array.from({ length: 199 }, redacted), ...Array.from({ length: 10 }, fresh)]);
    const outcome = await runRetention(store, { RETENTION_DRY_RUN: "false", RETENTION_ITEMS_DAYS: "1" }, now, FIXTURE);
    expect(outcome).toMatchObject({ complete: false, reason: "items_share_exceeded" });
    expect(rows.filter((r) => !r.redactedAt)).toHaveLength(10);
  });

  it("a period typo on a small table with nothing redacted yet redacts nothing", async () => {
    const { store, rows } = memoryStore(Array.from({ length: 30 }, fresh));
    const outcome = await runRetention(store, { RETENTION_DRY_RUN: "false", RETENTION_ITEMS_DAYS: "1" }, now, FIXTURE);
    expect(outcome).toMatchObject({ complete: false, reason: "items_share_exceeded" });
    expect(rows.every((r) => r.redactedAt === null)).toBe(true);
  });

  it("an ordinary night after years of redaction still passes", async () => {
    const { store, rows } = memoryStore([...Array.from({ length: 900 }, redacted), old(1), ...Array.from({ length: 19 }, fresh)]);
    const outcome = await runRetention(store, { RETENTION_DRY_RUN: "false" }, now, FIXTURE);
    expect(outcome.complete).toBeUndefined();
    expect(outcome.counts).toMatchObject({ items_live: 20, items_expired: 1, items_redacted: 1 });
    expect(rows[900].redactedAt).toEqual(now);
  });

  it("a table whose rows are all redacted is fine", async () => {
    const { store } = memoryStore(Array.from({ length: 50 }, redacted));
    const outcome = await runRetention(store, { RETENTION_DRY_RUN: "false" }, now, FIXTURE);
    expect(outcome).toEqual({ counts: { dry_run: 0, items_live: 0, items_expired: 0 } });
  });


  it("an empty table is fine for retention", async () => {
    const { store } = memoryStore([]);
    expect((await runRetention(store, { RETENTION_DRY_RUN: "0" }, now, FIXTURE)).complete).toBeUndefined();
  });

  it("a retry with the old values cannot restore a redacted row", async () => {
    const { store, rows } = memoryStore([old(1), ...Array.from({ length: 19 }, fresh)]);
    const staleCopy = { ...rows[0] };
    await runRetention(store, { RETENTION_DRY_RUN: "false" }, now, FIXTURE);
    // The retried write (stale form, replayed request) goes through the service guard first.
    expect(() => assertNotRedacted(rows[0])).toThrow(/retention/);
    // A second retention run does not touch it again either.
    expect((await runRetention(store, { RETENTION_DRY_RUN: "false" }, now, FIXTURE)).counts.items_expired).toBe(0);
    expect(rows[0].title).not.toBe(staleCopy.title);
  });

});

describe("retention registry", () => {
  it("covers every tenant table: a period, or a reason why there is no personal data", () => {
    const listed = [...RETENTION_REGISTRY.map((e) => e.table), ...Object.keys(NO_PERSONAL_DATA)].sort();
    expect(listed).toEqual([...TENANT_TABLES].sort());
  });

  it("docs/RETENTION.md carries the generated privacy-note lines", () => {
    const doc = readFileSync(path.join(root, "docs", "RETENTION.md"), "utf8");
    for (const line of privacyNoteLines()) expect(doc).toContain(line);
  });

  it("the period follows the setting, never 0 or forever", () => {
    const entry: RetentionEntry = { table: "t", label: "T", personalColumns: ["a"], periodSetting: "P", defaultDays: 30 };
    expect(privacyNoteLines([entry], { P: "90" })[0]).toContain("kept 90 days");
    expect(privacyNoteLines([entry], { P: "0" })[0]).toContain("kept 30 days");
  });
});
