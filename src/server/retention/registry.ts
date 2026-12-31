/**
 * Retention registry (lab learnings, rule 5).
 *
 * WHY: passport names and birth dates were once kept forever, and the first
 * retention fix could write personal data back over a redacted row.
 *
 * EVERY table that holds personal data has ONE entry here: which columns are
 * personal, how long they are kept (a setting, with a default the customer
 * signed off), and what happens after that. From this list come
 *  - the nightly retention job (`retention-job.ts`),
 *  - the privacy-note lines (`privacyNoteLines`, written to docs/RETENTION.md
 *    and checked by `tests/unit/retention.test.ts`),
 *  - the coverage test: a schema table with an `organisationId` must be
 *    either listed here or in `NO_PERSONAL_DATA` with a reason.
 *
 * The period is a CUSTOMER decision (docs/OFFEN.md lists it until signed off).
 */

export interface RetentionEntry {
  /** Database table (`@@map` name). */
  table: string;
  /** Human name for the privacy note, in English (the note is translated with the rest of the legal text). */
  label: string;
  /** Columns holding personal data. Redaction blanks exactly these. */
  personalColumns: readonly string[];
  /** Setting that holds the period in days, e.g. `RETENTION_NOTES_DAYS`. */
  periodSetting: string;
  defaultDays: number;
}

export const RETENTION_REGISTRY: readonly RetentionEntry[] = [
  {
    table: "notes",
    label: "Notes",
    personalColumns: ["title", "body"],
    periodSetting: "RETENTION_NOTES_DAYS",
    defaultDays: 365,
  },
  // The same period as the note it belongs to: a part never outlives the promise made for the whole.
  {
    table: "note_sections",
    label: "Note sections",
    personalColumns: ["title", "body"],
    periodSetting: "RETENTION_NOTES_DAYS",
    defaultDays: 365,
  },
];

/**
 * Rows that carry their OWN retention date (docs/FRAME.md 7c, check 35n):
 * the row says until when it is kept (`dateColumn`, a timestamp such as
 * `retainUntil` or `expiresAt`), for example because the customer chose a
 * period per record. The nightly job redacts a row once that date has passed,
 * with the same guards (dry run by default, at most 10 % of the live rows).
 * Every entry states its `reason` and a `maxDays` upper limit (1 to 3650):
 * a row is also redacted `maxDays` after its creation, whatever its own date
 * says, so an empty or far-future date never means "kept forever"
 * (`rowDateProblems`, tests/unit/retention.test.ts).
 */
export interface RowDateRetentionEntry {
  table: string;
  label: string;
  personalColumns: readonly string[];
  /** Timestamp column with the row's own "kept until". */
  dateColumn: string;
  /** Why the row carries its own date (for the review and the privacy note owner). */
  reason: string;
  /** Upper limit in days after creation, whatever the row's own date says (1 to 3650). */
  maxDays: number;
}

/** The longest upper limit a row-date entry may name, in days (ten years). */
export const ROW_DATE_MAX_DAYS = 3650;

/** Problems of the row-date list: every entry names a column, a reason and a bounded maximum. */
export function rowDateProblems(entries: readonly RowDateRetentionEntry[]): string[] {
  const out: string[] = [];
  for (const entry of entries) {
    if (typeof entry.reason !== "string" || entry.reason.trim() === "") out.push(`${entry.table}: names no reason`);
    if (!Number.isInteger(entry.maxDays) || entry.maxDays < 1 || entry.maxDays > ROW_DATE_MAX_DAYS)
      out.push(`${entry.table}: maxDays must be a whole number from 1 to ${ROW_DATE_MAX_DAYS}`);
    if (typeof entry.dateColumn !== "string" || entry.dateColumn.trim() === "") out.push(`${entry.table}: names no dateColumn`);
  }
  return out;
}

export const RETENTION_BY_ROW_DATE: readonly RowDateRetentionEntry[] = [];

/**
 * Rows bound to a lifecycle instead of an age (docs/FRAME.md 7c, check 35n):
 * kept while the membership (`member`) or the organisation's use of the Lab
 * (`organisation`) lasts, and erased with it. A `member` table must have a
 * `delete_rows` or `anonymise` entry in PERSON_PLAN (platform-delete-member);
 * an `organisation` table is removed by the tenant deletion (platform-delete).
 * Example: a mirror of the Suite membership (name, e-mail, role).
 */
export type Lifecycle = "member" | "organisation";

export interface LifecycleEntry {
  label: string;
  personalColumns: readonly string[];
  endsWith: Lifecycle;
}

export const LIFECYCLE_BOUND: Readonly<Record<string, LifecycleEntry>> = {};

/**
 * Problems of the lifecycle list against the person deletion plan: a `member`
 * table that the person deletion never touches would be kept forever.
 */
export function lifecycleProblems(
  lifecycle: Readonly<Record<string, LifecycleEntry>>,
  personPlan: readonly { table: string; treatment: string }[],
): string[] {
  const out: string[] = [];
  for (const [table, entry] of Object.entries(lifecycle)) {
    if (entry.endsWith !== "member" && entry.endsWith !== "organisation")
      out.push(`${table}: endsWith must be "member" or "organisation"`);
    if (entry.personalColumns.length === 0) out.push(`${table}: names no personal column`);
    if (
      entry.endsWith === "member" &&
      !personPlan.some((p) => p.table === table && (p.treatment === "delete_rows" || p.treatment === "anonymise"))
    )
      out.push(`${table}: bound to the membership but not erased by PERSON_PLAN`);
  }
  return out;
}

/** Tenant tables WITHOUT personal data in their own columns, each with the reason. */
export const NO_PERSONAL_DATA: Readonly<Record<string, string>> = {
  organisations: "Mirror of the Suite organisation: id, slug, name of a company.",
  api_keys: "Key hash, scopes and the Suite user id of the creator; deleted with the person (platform-delete-member).",
  access_entries: "Who may see or change a thing, by id; entries of a person go with the person (platform-delete-member).",
  access_events: "What happened to a list, by id, never a title; the actor is anonymised with the person (platform-delete-member).",
  access_consents: "Agreements between owners, by id; anonymised with the person (platform-delete-member).",
  access_blocked: "Marks that an entry may not come back, by id; removed with the person (platform-delete-member).",
  access_pending_entries: "Entries that wait for a consent, by id; removed with the person (platform-delete-member).",
  access_offboarding_items: "What an offboarding case listed, by id; removed with the person (platform-delete-member).",
  access_migration: "One row per organisation about its move to the access lists: counts, ids and times.",
};

/**
 * Tenant tables that hold work and no data: a row goes when its work is done. They
 * stand in no export (`LEFT_OUT_OF_THE_EXPORT`), so each says here when it ends.
 */
export const WORK_LISTS: Readonly<Record<string, string>> = {
  brain_marks:
    "What The Brain still has to forget or to be told anew, by id and address, never a title or a text; a row goes as soon as The Brain has done it, and all of them with the organisation (platform-delete), except that one row with nothing but its id may stay a few minutes while a request is on its way.",
};

/**
 * Pre-deploy safety dumps (ops/deploy/production-deploy.sh) hold ALL tenants,
 * including rows deleted or redacted since. Default maximum age in days; the
 * host setting `PRE_DEPLOY_DUMP_MAX_DAYS` overrides it. Keep in sync with the
 * script's default (tests/unit/deployment-env.test.ts checks it).
 */
export const PRE_DEPLOY_DUMP_MAX_DAYS = 7;

/** Period in days from the setting; empty or unusable = the default (never 0, never "forever"). */
export function periodDays(entry: RetentionEntry, env: Record<string, string | undefined>): number {
  const raw = env[entry.periodSetting]?.trim();
  const n = Number(raw);
  if (!raw || !Number.isInteger(n) || n < 1) return entry.defaultDays;
  return n;
}

/** The lines for the privacy note, one per table, naming the period. */
export function privacyNoteLines(
  registry: readonly RetentionEntry[] = RETENTION_REGISTRY,
  env: Record<string, string | undefined> = {},
  byRowDate: readonly RowDateRetentionEntry[] = RETENTION_BY_ROW_DATE,
  lifecycle: Readonly<Record<string, LifecycleEntry>> = LIFECYCLE_BOUND,
): string[] {
  const span: Record<Lifecycle, string> = {
    member: "the person is a member of the organisation",
    organisation: "the organisation uses this Lab",
  };
  return [
    ...registry.map(
      (entry) =>
        `- ${entry.label} (${entry.personalColumns.join(", ")}): kept ${periodDays(entry, env)} days after creation, then the personal content is erased for good.`,
    ),
    ...byRowDate.map(
      (entry) =>
        `- ${entry.label} (${entry.personalColumns.join(", ")}): kept until the retention date stored with each record, at most ${entry.maxDays} days after creation, then the personal content is erased for good.`,
    ),
    ...Object.values(lifecycle).map(
      (entry) =>
        `- ${entry.label} (${entry.personalColumns.join(", ")}): kept while ${span[entry.endsWith]}, then erased for good.`,
    ),
  ];
}
