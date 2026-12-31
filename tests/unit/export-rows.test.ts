import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { blankUnexported, rowsOfExported } from "@/lib/access/export-rows";
import { LAB_KEY } from "@/lib/lab";

/** What may leave in the tenant export (contract 24i.4, 24k.9 and 24u.9). */
describe("rowsOfExported", () => {
  const things = new Set(["note:n1", "note:n2", "note_section:s1"]);
  const row = (more: object = {}) => ({
    objectType: "note",
    objectId: "n1",
    ...more,
  });
  const leaves = (one: ReturnType<typeof row>) =>
    rowsOfExported(things, [one]).length === 1;

  it("lets a row leave with its thing, and only with it", () => {
    expect(leaves(row())).toBe(true);
    expect(leaves(row({ objectId: "secret" }))).toBe(false);
    expect(leaves(row({ objectType: "note_section" }))).toBe(false);
  });

  it("keeps back a row that names a thing which stays, here or in another product", () => {
    const uses = (thing: string) => leaves(row({ usedBy: `thing:${thing}` }));
    expect(uses(`${LAB_KEY}/note/n2`)).toBe(true);
    expect(uses(`${LAB_KEY}/note/secret`)).toBe(false);
    expect(uses("leadlab/lead/n2")).toBe(false);
    expect(
      leaves(row({ after: { usedBy: `thing:${LAB_KEY}/note/secret` } })),
    ).toBe(false);
  });

  it("keeps back the move of a section out of a note which stays", () => {
    const moved = (parentId: string) =>
      leaves({
        objectType: "note_section",
        objectId: "s1",
        before: { parentId },
      } as ReturnType<typeof row>);
    expect(moved("n2")).toBe(true);
    expect(moved("secret")).toBe(false);
  });

  it("keeps back the row that says nobody had to be asked: it is no consent", () => {
    expect(leaves(row({ origin: "person" }))).toBe(true);
    expect(leaves(row({ origin: "nobody_asked" }))).toBe(false);
  });
});

describe("blankUnexported", () => {
  const notes = new Set(["n1", "n2"]);

  it("empties a field that names something which stays, and nothing else of the row", () => {
    const row = { id: "s1", noteId: "secret", title: "Seen by all" };
    expect(blankUnexported(row, { noteId: { exported: notes } })).toEqual({
      id: "s1",
      noteId: null,
      title: "Seen by all",
    });
    expect(row.noteId).toBe("secret");
  });

  it("leaves a field alone that names something exported, or nothing", () => {
    for (const noteId of ["n1", null]) {
      const row = { id: "s1", noteId };
      expect(blankUnexported(row, { noteId: { exported: notes } })).toEqual(
        row,
      );
    }
  });

  it("takes out of a list only what stays", () => {
    expect(
      blankUnexported(
        { noteIds: ["n1", "secret", "n2"] },
        { noteIds: { exported: notes } },
      ),
    ).toEqual({ noteIds: ["n1", "n2"] });
  });

  it("empties what speaks of the same thing with it, also when the id is gone already", () => {
    const fields = {
      accountId: { exported: new Set(["a1"]), with: ["calendar", "error"] },
    } as const;
    const row = (accountId: string | null) => ({
      id: "b1",
      accountId,
      calendar: "anna@example.com",
      error: "The calendar of Anna did not answer.",
    });
    expect(blankUnexported(row("a1"), fields)).toEqual(row("a1"));
    for (const id of ["secret", null])
      expect(blankUnexported(row(id), fields)).toEqual({
        id: "b1",
        accountId: null,
        calendar: null,
        error: null,
      });
  });
});
