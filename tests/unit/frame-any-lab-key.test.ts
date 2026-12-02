import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  loadFrameManifest,
  normaliseText,
  sha256,
} from "../../scripts/support/frame-manifest.mjs";

/**
 * Block 18 maps a Lab's own key and name back to the template's before it
 * hashes a frame file. So a frame file must hold no other word that a Lab
 * key could equal or be part of, or the Lab with that key could never match
 * the template. Every frame file, renamed the way `npm run rename` does it,
 * must give the template's digest for ANY valid key.
 */

const repoRoot = path.resolve(__dirname, "..", "..");
const TEMPLATE_KEY = ["example", "lab"].join("");
const TEMPLATE_NAME = ["Example", "Lab"].join("");
// Files `npm run rename` does not touch (scripts/rename-lab.mjs SKIP_FILES).
const RENAME_SKIPS = new Set(["rename-lab.mjs", "check-frame.mjs"]);

const manifest = loadFrameManifest();
const frameFiles = Object.keys(manifest?.files ?? {});
const raw = (rel: string) =>
  readFileSync(path.join(repoRoot, ...rel.split("/")), "utf8");
// This repository's own names: the template's, or a Lab's after `npm run rename`.
const OWN = {
  labKey: /LAB_KEY\s*=\s*"([^"]+)"/.exec(raw("src/lib/lab.ts"))?.[1] ?? TEMPLATE_KEY,
  labName: /LAB_NAME\s*=\s*"([^"]+)"/.exec(raw("src/lib/lab.ts"))?.[1] ?? TEMPLATE_NAME,
};
/** A frame file in the template's words: a Lab's own names are turned back first, as block 18 does. */
const read = (rel: string) =>
  OWN.labKey === TEMPLATE_KEY ? raw(rel) : normaliseText(raw(rel), OWN);

/** Every word in a frame file that has the shape of a Lab name. */
function labLikeWords(): Set<string> {
  const words = new Set<string>();
  for (const rel of frameFiles)
    for (const w of read(rel).match(/\b[A-Za-z]+lab\b/gi) ?? [])
      words.add(w);
  return words;
}

function renamed(rel: string, key: string, name: string): string {
  const text = read(rel);
  if (RENAME_SKIPS.has(path.basename(rel))) return text;
  return text
    .replaceAll(TEMPLATE_KEY, () => key)
    .replaceAll(TEMPLATE_NAME, () => name)
    .replaceAll(TEMPLATE_KEY.toUpperCase(), () => key.toUpperCase());
}

const display = (key: string) =>
  key.charAt(0).toUpperCase() + key.slice(1, -3) + "Lab";

// Every valid key that is a tail of the template's key, an ordinary one, and
// every Lab-shaped example word that any frame file holds.
const tails = [...TEMPLATE_KEY]
  .map((_, i) => TEMPLATE_KEY.slice(i))
  .filter((k) => /^[a-z]+lab$/.test(k) && k !== TEMPLATE_KEY);
const examples = [...labLikeWords()]
  .map((w) => w.toLowerCase())
  .filter((k) => /^[a-z]+lab$/.test(k) && k !== TEMPLATE_KEY);
const KEYS = [...new Set(["anylab", "zqlab", ...tails, ...examples])];

describe("block 18 holds for a Lab with any key", () => {
  it("the manifest lists frame files", () => {
    expect(frameFiles.length).toBeGreaterThan(10);
  });

  it("no frame file uses a Lab-shaped example name besides the template's own", () => {
    const others = [...labLikeWords()].filter(
      (w) => w.toLowerCase() !== TEMPLATE_KEY,
    );
    expect(others).toEqual([]);
  });

  it.each(KEYS)("a Lab with key %s holds every frame file byte for byte", (key) => {
    const names = { labKey: key, labName: display(key) };
    const mismatched = frameFiles.filter(
      (rel) =>
        sha256(normaliseText(renamed(rel, key, names.labName), names)) !==
        manifest.files[rel],
    );
    expect(mismatched).toEqual([]);
  });
});

describe("the rename keeps the places that name the template", () => {
  const manifestScript = "scripts/support/frame-manifest.mjs";

  it.each(KEYS)("after a rename to %s the refusal still names the template", (key) => {
    const text = renamed(manifestScript, key, display(key));
    const refusal = text.match(/"refused: [^\n]*|`refused: [^\n]*/)?.[0] ?? "";
    expect(refusal).toContain("LAB_KEY ${TEMPLATE.key}");
    expect(refusal).not.toContain(key);
    expect(text).toMatch(/key:\s*\["example",\s*"lab"\]\.join\(""\)/);
    expect(text).toMatch(/name:\s*\["Example",\s*"Lab"\]\.join\(""\)/);
    // The comments name the template too, never the Lab.
    expect(text).not.toMatch(new RegExp(`\b${key}\b`, "i"));
  });

  it.each(KEYS)("after a rename to %s docs/FRAME.md block 8 still describes the template's names", (key) => {
    const text = renamed("docs/FRAME.md", key, display(key));
    const rule = text.slice(text.indexOf("- **8 Renamed and example replaced.**"));
    expect(rule.slice(0, 300)).toMatch(/no template key or\s+display name/);
    expect(rule.slice(0, 300)).not.toContain(key);
  });
});
