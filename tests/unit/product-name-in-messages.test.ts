import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

/**
 * The product is called "Beyondles HorAIzon", in full, everywhere a customer
 * reads it (Dev #453, contract 7.2). This test reads every message file, so a
 * text that comes with a sync is held to it like the Lab's own.
 */
const DIR = path.resolve(__dirname, "../../messages");
const files = readdirSync(DIR).filter((name) => name.endsWith(".json"));

/** Dotted keys of the texts that shorten the name, spell it differently or put an article before it. */
function shortened(tree: unknown, prefix = ""): string[] {
  if (typeof tree === "string") {
    const all = tree.match(/horaizon/gi)?.length ?? 0;
    const full = tree.match(/Beyondles HorAIzon(?![a-z])/g)?.length ?? 0;
    const article =
      /\b(?:the|der|die|das|dem|den|des)\s+Beyondles\s+HorAIzon\b/i.test(tree);
    return all === full && !article ? [] : [prefix];
  }
  if (typeof tree !== "object" || tree === null) return [];
  return Object.entries(tree).flatMap(([key, value]) =>
    shortened(value, prefix ? `${prefix}.${key}` : key),
  );
}

describe("the product name in the messages", () => {
  it("reads at least the two languages", () => {
    expect(files).toEqual(expect.arrayContaining(["de.json", "en.json"]));
  });

  it.each(files)("is written in full in %s", (name) => {
    expect(
      shortened(JSON.parse(readFileSync(path.join(DIR, name), "utf8"))),
    ).toEqual([]);
  });

  it("is recognised when it is shortened, misspelt or carries an article", () => {
    expect(
      shortened({
        a: { short: "Ask HorAIzon", second: "Beyondles HorAIzon and HorAIzon" },
        spelling: "Beyondles Horaizon",
        article: "Open the Beyondles HorAIzon",
        artikel: "In der Beyondles HorAIzon Suite",
        good: "An agent of Beyondles HorAIzon may use it.",
      }),
    ).toEqual(["a.short", "a.second", "spelling", "article", "artikel"]);
  });
});
