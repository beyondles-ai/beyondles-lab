import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { labPrincipals } from "@/lib/access/lab-principals";
import { accessRegistry } from "@/lib/access/registry";
import { LAB_KEY } from "@/lib/lab";
import {
  allowedLevel,
  levelsOffered,
  placeOf,
} from "@/lib/platform-client/core/access-list";

/** What this Lab declares about its things (contract 10.1). The columns are proven on the database: tests/db/access-registry. */
const ORG = "11111111-1111-4111-8111-111111111111";
const schema = readFileSync(
  path.resolve(__dirname, "../../prisma/schema.prisma"),
  "utf8",
);

describe("the access registry", () => {
  it("names every model of the schema that has access keys, and no other table", () => {
    const withKeys = [...schema.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)]
      .filter(([, , body]) => /^\s*accessKeys\s/m.test(body ?? ""))
      .map(
        ([, name, body]) => /@@map\("([^"]+)"\)/.exec(body ?? "")?.[1] ?? name,
      );
    expect(withKeys.length).toBeGreaterThan(0);
    expect(
      Object.values(accessRegistry.types)
        .map((type) => type.table)
        .sort(),
    ).toEqual(withKeys.sort());
  });

  it("belongs to this Lab, and a thing without an owner to the Lab's place", () => {
    expect(accessRegistry.productKey).toBe(LAB_KEY);
    expect(accessRegistry.core).toBe(false);
    expect(placeOf(accessRegistry, ORG)).toBe(
      `group:product-admins:${LAB_KEY}:${ORG}`,
    );
  });

  it("lets a note be read in public and never more, and a section not at all", () => {
    expect(allowedLevel(accessRegistry, "note", "public")).toBe("see");
    expect(allowedLevel(accessRegistry, "note_section", "public")).toBeNull();
    for (const kind of ["svc", "key", "runs", "thing"] as const) {
      expect(allowedLevel(accessRegistry, "note", kind), kind).toBeNull();
      expect(
        allowedLevel(accessRegistry, "note_section", kind),
        kind,
      ).toBeNull();
    }
  });

  it("offers `use` where something costs money, and only there", () => {
    expect(levelsOffered(accessRegistry, "note")).toEqual([
      "see",
      "use",
      "change",
    ]);
    expect(levelsOffered(accessRegistry, "note_section")).toEqual([
      "see",
      "change",
    ]);
  });

  it("keeps a section inside its note", () => {
    expect(accessRegistry.types.note_section?.parent).toEqual({
      type: "note",
      column: "noteId",
      relation: "note",
      required: true,
    });
    expect(accessRegistry.types.note?.parent).toBeUndefined();
  });

  it("declares what offboarding and the purge need, for every type", async () => {
    for (const type of Object.values(accessRegistry.types)) {
      expect(type.retention, type.name).toEqual({ expires: true });
      const facts = await type.offboardingFacts?.({ query: async () => [] }, [
        "a",
        "b",
      ]);
      expect([...(facts?.entries() ?? [])], type.name).toEqual([
        ["a", { holdsOutsiderData: false, hasScheduled: false }],
        ["b", { holdsOutsiderData: false, hasScheduled: false }],
      ]);
      expect(type.link("a b/c")).toMatch(/^\/[a-z/]+a%20b%2Fc$/);
      expect(type.labels.en).toBeTruthy();
      expect(type.labels.de).toBeTruthy();
    }
    expect(accessRegistry.companyKeys).toEqual({
      table: "api_keys",
      organisationColumn: "organisationId",
      creatorColumn: "createdByUserId",
      frozenAtColumn: "frozenAt",
    });
  });

  it("has no groups of its own", async () => {
    expect(await labPrincipals({} as never, "human")).toEqual([]);
  });
});
