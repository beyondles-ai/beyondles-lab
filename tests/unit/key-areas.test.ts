import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  keyAreaFindings,
  readAreas,
} from "../../scripts/support/key-areas.mjs";
import { AREAS } from "@/lib/areas";

/**
 * Block 32 of `npm run check:frame` (scripts/support/key-areas.mjs): the
 * real repo passes, and each way a Lab can leave the key areas rule fails
 * with a message that names the rule. The rule reads files only; here it
 * reads the real repo with single files replaced.
 */

const root = path.resolve(__dirname, "..", "..");
const real = {
  read: (rel: string) => readFileSync(path.join(root, rel), "utf8"),
  exists: (rel: string) => existsSync(path.join(root, rel)),
};

/** The real repo with some files replaced (`null` = the file is missing). */
function repoWith(overrides: Record<string, string | null>) {
  return {
    read: (rel: string) => {
      const over = overrides[rel];
      if (over === null) throw new Error(`ENOENT ${rel}`);
      return over ?? real.read(rel);
    },
    exists: (rel: string) =>
      rel in overrides ? overrides[rel] !== null : real.exists(rel),
  };
}

const AREAS_FILE = "src/lib/areas.ts";
const MANIFEST = "src/server/functions.manifest.ts";
const SCOPES_FILE = "src/lib/scopes.ts";
const ROUTE = "src/app/api/v1/functions.json/route.ts";
const INSTRUMENTATION = "src/instrumentation.ts";
const PUBLISHER = "src/lib/platform/function-catalogue.ts";
const CATALOGUE = "src/server/function-catalogue.ts";

const areas = real.read(AREAS_FILE);
const manifest = real.read(MANIFEST);
/**
 * The function entry that names `area: "<area>"` first, found by brace depth
 * so it works for a manifest written one entry per line or spread over
 * several lines. `at` is the index of the area property in the manifest.
 */
function entryInArea(area: string, source = manifest): { name: string; at: number; prop: string } | null {
  const prop = new RegExp(String.raw`(?<![\w$])area:\s*"${area}",?[ \t]*`).exec(source);
  if (!prop) return null;
  let depth = 0;
  for (let i = prop.index - 1; i >= 0; i--) {
    const c = source[i];
    if (c === "}") depth++;
    else if (c === "{" && depth-- === 0) {
      const name = /(\w+)\s*:\s*$/.exec(source.slice(0, i));
      return name ? { name: name[1], at: prop.index, prop: prop[0] } : null;
    }
  }
  return null;
}

/**
 * The cases mutate this Lab's own files, so they name no example area: A is
 * the first area that is not the frame's "keys" and has a function, B another one.
 */
const A = AREAS.find((a) => (a.id as string) !== "keys" && entryInArea(a.id)) ?? AREAS[0];
const B = AREAS.find((a) => a.id !== A.id)!;

/** The manifest with the area property of A's first function replaced. */
function withAreaOfA(replacement: string): { name: string; text: string } {
  const entry = entryInArea(A.id);
  if (!entry) throw new Error(`no function in area "${A.id}" in ${MANIFEST}`);
  return {
    name: entry.name,
    text: manifest.slice(0, entry.at) + replacement + manifest.slice(entry.at + entry.prop.length),
  };
}

/**
 * The catalogue's vocabulary line, whatever the Lab lists there (the frame's
 * `SCOPE_MODEL.ALL_SCOPES`, or that plus its legacy names).
 */
const VOCABULARY = /vocabulary:\s*(\[[^\n]*\]|[\w.]+),/;

const findingsWith = (overrides: Record<string, string | null>) =>
  keyAreaFindings(repoWith(overrides)).join("\n");

describe("key areas rule (check:frame block 32)", () => {
  it("passes on this repo", () => {
    expect(keyAreaFindings(real)).toEqual([]);
  });

  it("finds a function's area in a manifest written on one line, whatever the area is called", () => {
    const oneLine =
      'export const FUNCTIONS = { listThings: { doors: { screen: "a", rest: "b" }, area: "stock", scopes: ["read"] }, sendThing: { area: "outbox" } };';
    expect(entryInArea("stock", oneLine)?.name).toBe("listThings");
    expect(entryInArea("outbox", oneLine)?.name).toBe("sendThing");
    expect(entryInArea("missing", oneLine)).toBeNull();
  });

  it("reads the same areas as the runtime list", () => {
    expect(readAreas(areas)).toEqual(
      AREAS.map((a) => ({ id: a.id, en: a.title.en, de: a.title.de })),
    );
  });

  it("fails a Lab without its areas file, or one that does not use defineAreas", () => {
    expect(findingsWith({ [AREAS_FILE]: null })).toMatch(
      /missing src\/lib\/areas\.ts/,
    );
    expect(
      findingsWith({ [AREAS_FILE]: "export const AREAS = [];\n" }),
    ).toMatch(/defineAreas/);
  });

  it("fails an area without a German or English title, a bad id and a repeated id", () => {
    const at = areas.indexOf(`id: "${A.id}"`);
    const deText = `de: ${JSON.stringify(A.title.de)}`;
    const deAt = areas.indexOf(deText, at);
    expect(at).toBeGreaterThanOrEqual(0);
    expect(deAt).toBeGreaterThan(at);
    const noGerman = areas.slice(0, deAt) + 'de: ""' + areas.slice(deAt + deText.length);
    expect(findingsWith({ [AREAS_FILE]: noGerman })).toMatch(
      new RegExp(`area "${A.id}" needs a title with an English and a German text`),
    );

    const badId = areas.replace(`id: "${B.id}"`, `id: "${B.id.toUpperCase()}"`);
    expect(findingsWith({ [AREAS_FILE]: badId })).toMatch(
      new RegExp(`area "${B.id.toUpperCase()}": the id must match`),
    );

    const twice = areas.replace(`id: "${B.id}"`, `id: "${A.id}"`);
    expect(findingsWith({ [AREAS_FILE]: twice })).toMatch(
      new RegExp(`area "${A.id}" is declared twice`),
    );
  });

  it("fails a function without an area and a function in an unknown area", () => {
    const { name, text: without } = withAreaOfA("");
    expect(without).not.toBe(manifest);
    expect(keyAreaFindings(repoWith({ [MANIFEST]: without }))).toEqual([
      `${MANIFEST}: ${name} declares no area (area: "<id>" from ${AREAS_FILE})`,
    ]);

    const { text: unknown } = withAreaOfA(`area: "elsewhere", `);
    expect(unknown).not.toBe(manifest);
    expect(findingsWith({ [MANIFEST]: unknown })).toMatch(
      new RegExp(`${name} names the unknown area "elsewhere"`),
    );
  });

  it("fails an area that no function names", () => {
    const moved = manifest.replaceAll(`area: "${B.id}"`, `area: "${A.id}"`);
    expect(findingsWith({ [MANIFEST]: moved })).toMatch(
      new RegExp(`area "${B.id}" has no function`),
    );
  });

  it("fails an area that collides with an extra scope", () => {
    const original = real.read(SCOPES_FILE);
    const scopes = original.replace(
      /export const LAB_SCOPES\b[^=]*=\s*\{/,
      (opening) => `${opening}
  "${A.id}:write": {
    de: "x",
    en: "x",
  },`,
    );
    expect(scopes).not.toBe(original);
    expect(findingsWith({ [SCOPES_FILE]: scopes })).toMatch(
      new RegExp(`area "${A.id}" collides with the extra scope "${A.id}:write"`),
    );
  });

  it("fails a Lab without the catalogue route or with a route that does not serve the catalogue", () => {
    expect(findingsWith({ [ROUTE]: null })).toMatch(
      /missing src\/app\/api\/v1\/functions\.json\/route\.ts/,
    );
    expect(
      findingsWith({
        [ROUTE]: "export function GET() { return Response.json({}); }\n",
      }),
    ).toMatch(/functionCatalogueResponse/);
  });

  it("fails a Lab that never starts the publisher", () => {
    const instrumentation = real
      .read(INSTRUMENTATION)
      .replace(/\n\s*startCataloguePublisher\(\);/, "");
    expect(instrumentation).not.toBe(real.read(INSTRUMENTATION));
    expect(findingsWith({ [INSTRUMENTATION]: instrumentation })).toMatch(
      /does not call startCataloguePublisher\(\)/,
    );
    expect(findingsWith({ [PUBLISHER]: null })).toMatch(
      /missing src\/lib\/platform\/function-catalogue\.ts/,
    );
    expect(
      findingsWith({
        [PUBLISHER]:
          "export function startCataloguePublisher() { return () => {}; }\n",
      }),
    ).toMatch(/does not start the shared startFunctionCataloguePublisher/);
  });

  it("fails, never skips, when the manifest, the scopes file or the instrumentation is missing", () => {
    expect(findingsWith({ [MANIFEST]: null })).toMatch(
      /missing src\/server\/functions\.manifest\.ts/,
    );
    expect(findingsWith({ [SCOPES_FILE]: null })).toMatch(
      /missing src\/lib\/scopes\.ts/,
    );
    expect(findingsWith({ [INSTRUMENTATION]: null })).toMatch(
      /missing src\/instrumentation\.ts/,
    );
  });

  it("fails an area that collides with a legacy name in the catalogue's vocabulary", () => {
    const catalogue = real
      .read(CATALOGUE)
      .replace(VOCABULARY, (_line, list: string) => `vocabulary: [...${list}, "${A.id}:read"],`);
    expect(catalogue).not.toBe(real.read(CATALOGUE));
    expect(findingsWith({ [CATALOGUE]: catalogue })).toMatch(
      new RegExp(`area "${A.id}" collides with the legacy scope "${A.id}:read" in src/server/function-catalogue\.ts`),
    );
    // A legacy name that is no area scope is fine.
    const harmless = real
      .read(CATALOGUE)
      .replace(VOCABULARY, (_line, list: string) => `vocabulary: [...${list}, "${A.id}:export"],`);
    expect(keyAreaFindings(repoWith({ [CATALOGUE]: harmless }))).toEqual([]);
  });

  it("fails a catalogue that publishes without the doorless-area filter (item 13)", () => {
    const unfiltered = real
      .read(CATALOGUE)
      .replace(
        "buildFunctionCatalogue(withPublishedAreasOnly(catalogueInput()))",
        "buildFunctionCatalogue(catalogueInput())",
      );
    expect(unfiltered).not.toBe(real.read(CATALOGUE));
    expect(findingsWith({ [CATALOGUE]: unfiltered })).toMatch(
      /must build the catalogue as buildFunctionCatalogue\(withPublishedAreasOnly/,
    );
    expect(keyAreaFindings(real)).toEqual([]);
  });
});
