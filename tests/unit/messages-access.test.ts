import { describe, expect, it } from "vitest";

import de from "../../messages/de.json";
import en from "../../messages/en.json";

/**
 * The texts around the access lists (Dev #453): every refusal a person can
 * meet has words of its own in both languages, deleting says "trash", and no
 * text still names the three old containers.
 */
type Tree = { [key: string]: string | Tree };
const LANGUAGES = { en: en as unknown as Tree, de: de as unknown as Tree };

const at = (tree: Tree, key: string): unknown =>
  key
    .split(".")
    .reduce<unknown>((node, part) => (node as Tree | undefined)?.[part], tree);

const texts = (tree: Tree, prefix = ""): [string, string][] =>
  Object.entries(tree).flatMap(([key, value]) =>
    typeof value === "string"
      ? [[`${prefix}${key}`, value] as [string, string]]
      : texts(value, `${prefix}${key}.`),
  );
const placeholders = (text: string): string[] =>
  [...text.matchAll(/\{(\w+)/g)].map((m) => m[1]).sort();

describe.each(Object.entries(LANGUAGES))(
  "access texts (%s)",
  (_language, tree) => {
    it.each([
      "nav.trash",
      "notes.newHint",
      "notes.colAccess",
      "notes.errors.maintenance",
      "notes.errors.key_frozen",
      "notes.errors.ai_not_configured",
      "notes.errors.rate_limited",
      "notes.sections.title",
      "notes.sections.emptyTitle",
      "notes.sections.errorTitle",
      "notes.summary.button",
      "notes.summary.working",
      "trash.title",
      "trash.intro",
      "publicNote.kicker",
    ])("has a text for %s", (key) => {
      expect(at(tree, key), key).toEqual(expect.stringMatching(/\S/));
    });

    it("a frozen key hears neither why nor of whom", () => {
      expect(at(tree, "notes.errors.key_frozen")).not.toMatch(
        /person|created it|erstellt hat|left|nicht mehr da|return|zurück|because|weil/i,
      );
    });

    it("gives every refusal its own words", () => {
      const errors = Object.values((at(tree, "notes.errors") ?? {}) as Tree);
      expect(new Set(errors).size).toBe(errors.length);
    });

    it("never says that the delete button of a note is final", () => {
      for (const key of [
        "notes.delete",
        "notes.deleteHint",
        "notes.deleteHintColleague",
        "notes.sections.delete",
      ]) {
        expect(String(at(tree, key)), key).toMatch(/trash|papierkorb/i);
        expect(String(at(tree, key)), key).not.toMatch(/permanent|endgültig/i);
      }
    });

    it("carries the texts of the shared dialog", () => {
      expect(at(tree, "share.access.button")).toEqual(expect.any(String));
      expect(at(tree, "share.access.trash.title")).toEqual(expect.any(String));
    });

    it("has no dash or arrow in the Lab's own access texts", () => {
      const own = [
        ...texts(at(tree, "notes") as Tree),
        ...texts((at(tree, "trash") ?? {}) as Tree),
        ...texts((at(tree, "publicNote") ?? {}) as Tree),
      ];
      expect(own.filter(([, text]) => /[–—→←]/.test(text))).toEqual([]);
    });
  },
);

describe("access texts in both languages", () => {
  it("have the same keys and the same placeholders", () => {
    const shape = (tree: Tree) =>
      texts(tree)
        .map(([key, text]) => `${key} ${placeholders(text).join(",")}`)
        .sort();
    const own = (tree: Tree): Tree =>
      Object.fromEntries(
        Object.entries(tree).filter(([key]) =>
          ["nav", "notes", "trash", "publicNote"].includes(key),
        ),
      );
    expect(shape(own(LANGUAGES.de))).toEqual(shape(own(LANGUAGES.en)));
  });
});
