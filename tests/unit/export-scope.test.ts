import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  omittedRows,
  ownRowsOnly,
  scopeOfExported,
} from "@/lib/access/export-scope";
import { accessRegistry, type AccessType } from "@/lib/access/registry";

import { exportFilesFindings } from "../../scripts/support/lab-extensions.mjs";

const ANNA = "aaaaaaaa-1111-4222-8333-444444444444";
const BEN = "bbbbbbbb-1111-4222-8333-444444444444";

/** The one set that decides over rows and files alike (needs N18). */
describe("scopeOfExported", () => {
  it("knows every type of the registry by the rows that left, and mixes no two of them", () => {
    const types = Object.entries(accessRegistry.types);
    expect(types.length).toBeGreaterThan(1);
    const entities = Object.fromEntries(
      types.map(([type, { table }]) => [table, [{ id: `${type}-1` }]]),
    );
    const scope = scopeOfExported({ entities });
    expect([...scope.things].sort()).toEqual(
      types.map(([type]) => `${type}:${type}-1`).sort(),
    );
    for (const [type] of types) {
      expect([...scope.ids(type as AccessType)]).toEqual([`${type}-1`]);
      for (const [other] of types)
        expect(scope.has(type as AccessType, `${other}-1`)).toBe(
          type === other,
        );
    }
  });

  it("attack: a type whose table is not in the export is empty, never all", () => {
    const scope = scopeOfExported({ entities: { notes: [{ id: "n1" }] } });
    expect(scope.has("note", "n1")).toBe(true);
    expect(scope.has("note_section", "n1")).toBe(false);
    expect(scope.ids("note_section").size).toBe(0);
    expect(scopeOfExported({ entities: {} }).things.size).toBe(0);
  });

  it("attack: no id, an unknown id and an unknown type are never in it", () => {
    const scope = scopeOfExported({ entities: { notes: [{ id: "n1" }] } });
    for (const id of [null, "", "n2", "note:n1"])
      expect(scope.has("note", id), String(id)).toBe(false);
    for (const type of ["constructor", "toString", "notes"]) {
      expect(scope.has(type as AccessType, "n1"), type).toBe(false);
      expect(scope.ids(type as AccessType).size, type).toBe(0);
    }
  });

  it("stops on a row without its id: its file would be missing and nobody would know", () => {
    for (const row of [{ title: "x" }, { id: null }, { id: "" }, null])
      expect(() => scopeOfExported({ entities: { notes: [row] } })).toThrow(
        /notes/,
      );
  });
});

describe("ownRowsOnly", () => {
  const chats = [
    { id: "c1", userId: ANNA },
    { id: "c2", userId: BEN },
    { id: "c3", userId: ANNA.toUpperCase() },
    { id: "c4", userId: null },
  ];
  const ids = (exportedBy: string | undefined) => {
    const { rows, left } = ownRowsOnly(chats, "userId", exportedBy);
    return [rows.map(({ id }) => id), left];
  };

  it("keeps the rows of who exports, in any spelling of his id, and counts the others", () => {
    expect(ids(ANNA)).toEqual([["c1", "c3"], 2]);
    expect(ids(ANNA.toUpperCase())).toEqual([["c1", "c3"], 2]);
  });

  it("attack: with nobody named no personal row leaves, also not one without a person", () => {
    expect(ids(undefined)).toEqual([[], 4]);
    expect(ids("")).toEqual([[], 4]);
    expect(ownRowsOnly([{ id: "c5", userId: "" }], "userId", "").rows).toEqual(
      [],
    );
  });

  it("changes nothing it was handed", () => {
    const before = structuredClone(chats);
    ownRowsOnly(chats, "userId", BEN);
    expect(chats).toEqual(before);
  });
});

describe("omittedRows", () => {
  it("adds no field when nothing is missing, so the answer is the one of before", () => {
    expect(omittedRows([])).toEqual({});
    expect(
      Object.keys(
        omittedRows([{ table: "notes", rows: 0, reason: "not-shared" }]),
      ),
    ).toEqual([]);
  });

  it("says one number for a table and a reason, and leaves out what is complete", () => {
    expect(
      omittedRows([
        { table: "chats", rows: 2, reason: "personal" },
        { table: "notes", rows: 0, reason: "not-shared" },
        { table: "chats", rows: 3, reason: "personal" },
        { table: "chats", rows: 1, reason: "outside-product" },
      ]),
    ).toEqual({
      omitted: [
        { table: "chats", rows: 5, reason: "personal" },
        { table: "chats", rows: 1, reason: "outside-product" },
      ],
    });
  });

  it("attack: a person or an id handed in beside the number does not leave", () => {
    const line = {
      table: "chats",
      rows: 2,
      reason: "personal" as const,
      userId: BEN,
      ids: ["c1"],
    };
    expect(omittedRows([line])).toEqual({
      omitted: [{ table: "chats", rows: 2, reason: "personal" }],
    });
  });

  it("refuses a number that cannot be one", () => {
    for (const rows of [-1, 1.5, Number.NaN])
      expect(() =>
        omittedRows([{ table: "notes", rows, reason: "not-shared" }]),
      ).toThrow(/notes/);
  });
});

it("the example for the files of a Lab passes the check it is written for", () => {
  const rel = "src/server/services/platform-export-files.ts";
  const text = readFileSync(path.resolve(__dirname, "../..", rel), "utf8");
  expect(exportFilesFindings([{ rel, text }])).toEqual([]);
  // The code in the comment, the way a Lab takes it over.
  const example = /Example:\n([\s\S]*?)\*\//.exec(text)?.[1] ?? "";
  const code = example.replace(/^ \* ?/gm, "");
  expect(code).toContain("scopeOfExported(exported)");
  expect(exportFilesFindings([{ rel, text: code }])).toEqual([]);
});
