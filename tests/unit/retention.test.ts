import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { TENANT_TABLES } from "@/server/services/platform-export";
import { assertNotRedacted, REDACTED_TEXT, redactedValues } from "@/server/retention/redaction";
import { PERSON_PLAN } from "@/server/services/platform-delete-member";
import {
  LIFECYCLE_BOUND,
  lifecycleProblems,
  NO_PERSONAL_DATA,
  privacyNoteLines,
  RETENTION_BY_ROW_DATE,
  RETENTION_REGISTRY,
  type LifecycleEntry,
  type RetentionEntry,
  type RowDateRetentionEntry,
} from "@/server/retention/registry";
import { runRetention, type RetentionStore } from "@/server/retention/retention-job";
import { retentionFindings } from "../../scripts/support/lab-extensions.mjs";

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

describe("retention by the row's own date (check 35n)", () => {
  const ROW_DATE: readonly RowDateRetentionEntry[] = [
    { table: "records", label: "Records", personalColumns: ["name"], dateColumn: "retainUntil" },
  ];
  type Row = { retainUntil: Date | null; name: string; redactedAt: Date | null };
  function rowDateStore(rows: Row[]) {
    const due = (r: Row, cutoff: Date) => r.retainUntil !== null && r.retainUntil < cutoff && !r.redactedAt;
    const store: RetentionStore = {
      countLive: async () => rows.filter((r) => !r.redactedAt).length,
      countExpired: async (_t, cutoff, column) => {
        expect(column).toBe("retainUntil");
        return rows.filter((r) => due(r, cutoff)).length;
      },
      redactExpired: async (entry, cutoff, at) => {
        let n = 0;
        for (const r of rows.filter((x) => due(x, cutoff))) {
          Object.assign(r, redactedValues(entry.personalColumns), { redactedAt: at });
          n += 1;
        }
        return n;
      },
    };
    return { store, rows };
  }
  const kept = (): Row => ({ retainUntil: new Date("2027-01-01"), name: "kept", redactedAt: null });

  it("redacts a row once its own date has passed, never a row without a date", async () => {
    const { store, rows } = rowDateStore([
      { retainUntil: new Date("2026-10-06"), name: "Jane", redactedAt: null },
      { retainUntil: null, name: "no date", redactedAt: null },
      ...Array.from({ length: 18 }, kept),
    ]);
    const outcome = await runRetention(store, { RETENTION_DRY_RUN: "false" }, now, [], ROW_DATE);
    expect(outcome.counts).toMatchObject({ records_live: 20, records_expired: 1, records_redacted: 1 });
    expect(rows[0].redactedAt).toEqual(now);
    expect(rows[1].name).toBe("no date");
  });

  it("keeps the dry run default and the 10 % guard", async () => {
    const past = (): Row => ({ retainUntil: new Date("2025-01-01"), name: "x", redactedAt: null });
    const dry = rowDateStore([past(), ...Array.from({ length: 19 }, kept)]);
    await runRetention(dry.store, {}, now, [], ROW_DATE);
    expect(dry.rows[0].redactedAt).toBeNull();
    const many = rowDateStore([past(), past(), ...Array.from({ length: 8 }, kept)]);
    expect(await runRetention(many.store, { RETENTION_DRY_RUN: "false" }, now, [], ROW_DATE)).toMatchObject({
      complete: false,
      reason: "records_share_exceeded",
    });
  });
});

describe("lifecycle-bound rows (check 35n)", () => {
  const MEMBERS: Record<string, LifecycleEntry> = {
    members: { label: "Members", personalColumns: ["name", "email"], endsWith: "member" },
  };

  it("passes when the person deletion erases the member table", () => {
    expect(lifecycleProblems(MEMBERS, [{ table: "members", treatment: "delete_rows" }])).toEqual([]);
  });

  it("fails when nothing erases it, or the lifecycle is unknown", () => {
    expect(lifecycleProblems(MEMBERS, [])).toEqual(["members: bound to the membership but not erased by PERSON_PLAN"]);
    const odd = { x: { label: "X", personalColumns: ["a"], endsWith: "forever" } } as unknown as Record<string, LifecycleEntry>;
    expect(lifecycleProblems(odd, [])[0]).toMatch(/endsWith/);
  });

  it("the Lab's own lifecycle list has no problems", () => {
    expect(lifecycleProblems(LIFECYCLE_BOUND, PERSON_PLAN)).toEqual([]);
  });

  it("names the lifecycle in the privacy note", () => {
    const lines = privacyNoteLines([], {}, [{ table: "r", label: "Records", personalColumns: ["name"], dateColumn: "d" }], MEMBERS);
    expect(lines).toEqual([
      "- Records (name): kept until the retention date stored with each record, then the personal content is erased for good.",
      "- Members (name, email): kept while the person is a member of the organisation, then erased for good.",
    ]);
  });
});

describe("retention registry", () => {
  it("covers every tenant table: a period, a row date, a lifecycle, or a reason why there is no personal data", () => {
    const listed = [
      ...RETENTION_REGISTRY.map((e) => e.table),
      ...RETENTION_BY_ROW_DATE.map((e) => e.table),
      ...Object.keys(LIFECYCLE_BOUND),
      ...Object.keys(NO_PERSONAL_DATA),
    ].sort();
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

describe("check 35n: one retention registry", () => {
  const registry = (body: string) => ({ rel: "src/server/retention/registry.ts", text: body });

  it("passes the template and a member lifecycle in the registry", () => {
    expect(retentionFindings([registry('export const LIFECYCLE_BOUND = { members: { endsWith: "member" } };')])).toEqual([]);
    expect(retentionFindings([{ rel: "src/server/jobs/jobs.ts", text: "// RETENTION_REGISTRY is read here\nconst x = 1;" }])).toEqual([]);
  });

  it("fails an own retention list elsewhere and an unknown lifecycle", () => {
    const own = retentionFindings([{ rel: "src/lib/retention.ts", text: "export const RETENTION_REGISTRY = [];" }]);
    expect(own[0]).toMatch(/src\/lib\/retention.ts: declares RETENTION_REGISTRY.*35n/);
    const odd = retentionFindings([registry('export const LIFECYCLE_BOUND = { x: { endsWith: "forever" } };')]);
    expect(odd[0]).toMatch(/lifecycle "forever"/);
  });
});
