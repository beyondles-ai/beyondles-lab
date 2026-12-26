import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  ADDRESS_EXECUTORS,
  ADDRESS_PLAN,
  type AddressPlanEntry,
  PERSON_EXECUTORS,
  PERSON_PLAN,
} from "@/server/services/platform-delete-member";

/**
 * Every scalar column that can hold a Suite user (id, email) must have a
 * decision in `PERSON_PLAN`. A migration that adds such a column fails here
 * until somebody decides what deleting a person means for it.
 *
 * The pattern lives HERE and only here. Add columns the pattern cannot see
 * (a user id under an odd name) to `EXTRA_PERSON_COLUMNS`, with the reason.
 */
const PERSON_COLUMN =
  /(^|[a-z])(userId|UserId|ownerId|OwnerId|email|Email)$|ByUserId$|ById$|[a-z]By$/;
/** Columns of the access lists that hold a person inside a principal (`user:<id>`). */
const EXTRA_PERSON_COLUMNS: readonly string[] = [
  "access_entries.principal",
  "access_blocked.principal",
  "access_pending_entries.principal",
  "access_consents.circle",
];

interface Column {
  table: string;
  column: string;
}

function schemaColumns(): { all: Column[]; personal: Column[] } {
  const schema = readFileSync(
    path.resolve(__dirname, "..", "..", "prisma", "schema.prisma"),
    "utf8",
  );
  const blocks = [...schema.matchAll(/model\s+(\w+)\s*\{([\s\S]*?)\n\}/g)];
  const modelNames = new Set(blocks.map((b) => b[1]));
  const all: Column[] = [];
  for (const [, model, body] of blocks) {
    const table = /@@map\("([^"]+)"\)/.exec(body)?.[1] ?? model;
    for (const raw of body.split("\n")) {
      const line = raw.trim();
      if (!line || line.startsWith("//") || line.startsWith("@@")) continue;
      const match = /^(\w+)\s+(\w+)(\[\]|\?)?/.exec(line);
      if (!match) continue;
      const [, column, type] = match;
      if (modelNames.has(type)) continue; // relation field, not a column
      all.push({ table, column });
    }
  }
  const personal = all.filter(
    (c) =>
      PERSON_COLUMN.test(c.column) ||
      EXTRA_PERSON_COLUMNS.includes(`${c.table}.${c.column}`),
  );
  return { all, personal };
}

/** An address entry needs an executor and names an address column, never a user id. */
function addressPlanProblems(plan: readonly AddressPlanEntry[], executors: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const entry of plan) {
    if (!(entry.id in executors)) out.push(`${entry.id}: no executor`);
    if (!/email$/i.test(entry.column)) out.push(`${entry.id}: ${entry.column} is not an address column`);
  }
  for (const id of Object.keys(executors))
    if (!plan.some((e) => e.id === id)) out.push(`${id}: executor without entry`);
  return out;
}

describe("person deletion by address coverage", () => {
  const entry: AddressPlanEntry = { id: "guests_email", table: "guests", column: "email", treatment: "delete_rows", scope: "x" };
  it("passes the template and an entry with an executor", () => {
    expect(addressPlanProblems(ADDRESS_PLAN, ADDRESS_EXECUTORS)).toEqual([]);
    expect(addressPlanProblems([entry], { guests_email: () => 0 })).toEqual([]);
  });
  it("fails an entry without executor and one on a user-id column", () => {
    expect(addressPlanProblems([entry], {})).toHaveLength(1);
    expect(addressPlanProblems([{ ...entry, column: "ownerUserId" }], { guests_email: () => 0 })).toHaveLength(1);
  });
});

describe("person deletion coverage", () => {
  const { all, personal } = schemaColumns();
  const planned = new Set(
    [...PERSON_PLAN, ...ADDRESS_PLAN].map((e) => `${e.table}.${e.column}`),
  );

  it("finds the user columns every Lab has", () => {
    // Guards the regex itself: if it stopped matching, the next test would
    // pass for the wrong reason.
    const found = personal.map((c) => `${c.table}.${c.column}`);
    expect(found).toContain("api_keys.createdByUserId");
    expect(found).toEqual(
      expect.arrayContaining(["access_entries.grantedBy", "access_events.actorUserId", "notes.createdBy", ...EXTRA_PERSON_COLUMNS]),
    );
  });

  it("has a decision for every column that can hold a Suite user", () => {
    const missing = personal
      .map((c) => `${c.table}.${c.column}`)
      .filter((key) => !planned.has(key));
    expect(
      missing,
      `columns without a PERSON_PLAN entry: ${missing.join(", ")}`,
    ).toEqual([]);
  });

  it("only plans columns that exist in the schema", () => {
    const known = new Set(all.map((c) => `${c.table}.${c.column}`));
    for (const key of planned)
      expect(known.has(key), `${key} is not in the schema`).toBe(true);
  });

  it("has an executor for every entry that changes rows, and none for the rest", () => {
    for (const entry of PERSON_PLAN) {
      const has = entry.id in PERSON_EXECUTORS;
      expect(has, entry.id).toBe(entry.treatment !== "not_personal");
    }
    expect(Object.keys(PERSON_EXECUTORS).sort()).toEqual(
      PERSON_PLAN.filter((e) => e.treatment !== "not_personal")
        .map((e) => e.id)
        .sort(),
    );
  });

  it("uses unique statement ids", () => {
    expect(new Set(PERSON_PLAN.map((e) => e.id)).size).toBe(PERSON_PLAN.length);
  });

  it("gives a written reason for every not_personal entry", () => {
    for (const entry of PERSON_PLAN.filter(
      (e) => e.treatment === "not_personal",
    )) {
      expect(
        entry.reason?.trim().length ?? 0,
        `${entry.id} needs a reason`,
      ).toBeGreaterThan(10);
    }
  });
});
