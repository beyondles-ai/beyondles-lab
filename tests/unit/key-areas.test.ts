import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  keyAreaFindings,
  readAreas,
} from "../../scripts/support/key-areas.mjs";
import { AREAS } from "@/lib/areas";

/**
 * Block 18 of `npm run check:frame` (scripts/support/key-areas.mjs): the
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
const findingsWith = (overrides: Record<string, string | null>) =>
  keyAreaFindings(repoWith(overrides)).join("\n");

describe("key areas rule (check:frame block 18)", () => {
  it("passes on this repo", () => {
    expect(keyAreaFindings(real)).toEqual([]);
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
    const noGerman = areas.replace(
      'title: { en: "Notes", de: "Notizen" }',
      'title: { en: "Notes", de: "" }',
    );
    expect(noGerman).not.toBe(areas);
    expect(findingsWith({ [AREAS_FILE]: noGerman })).toMatch(
      /area "notes" needs a title with an English and a German text/,
    );

    const badId = areas.replace('id: "keys"', 'id: "Keys"');
    expect(findingsWith({ [AREAS_FILE]: badId })).toMatch(
      /area "Keys": the id must match/,
    );

    const twice = areas.replace('id: "keys"', 'id: "notes"');
    expect(findingsWith({ [AREAS_FILE]: twice })).toMatch(
      /area "notes" is declared twice/,
    );
  });

  it("fails a function without an area and a function in an unknown area", () => {
    const without = manifest.replace(
      /(getNote: \{\n\s+service: "notes",)\n\s+area: "notes",/,
      "$1",
    );
    expect(without).not.toBe(manifest);
    expect(keyAreaFindings(repoWith({ [MANIFEST]: without }))).toEqual([
      `${MANIFEST}: getNote declares no area (area: "<id>" from ${AREAS_FILE})`,
    ]);

    const unknown = manifest.replace(
      /(getNote: \{\n\s+service: "notes",\n\s+area: )"notes"/,
      '$1"elsewhere"',
    );
    expect(unknown).not.toBe(manifest);
    expect(findingsWith({ [MANIFEST]: unknown })).toMatch(
      /getNote names the unknown area "elsewhere"/,
    );
  });

  it("fails an area that no function names", () => {
    const keysAsNotes = manifest.replaceAll('area: "keys"', 'area: "notes"');
    expect(findingsWith({ [MANIFEST]: keysAsNotes })).toMatch(
      /area "keys" has no function/,
    );
  });

  it("fails an area that collides with an extra scope", () => {
    const scopes = real
      .read(SCOPES_FILE)
      .replace(
        '"notes:delete": {',
        '"notes:write": {\n    de: "x",\n    en: "x",\n  },\n  "notes:delete": {',
      );
    expect(findingsWith({ [SCOPES_FILE]: scopes })).toMatch(
      /area "notes" collides with the extra scope "notes:write"/,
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
      .replace(
        "vocabulary: SCOPE_MODEL.ALL_SCOPES,",
        'vocabulary: [...SCOPE_MODEL.ALL_SCOPES, "notes:read"],',
      );
    expect(catalogue).not.toBe(real.read(CATALOGUE));
    expect(findingsWith({ [CATALOGUE]: catalogue })).toMatch(
      /area "notes" collides with the legacy scope "notes:read" in src\/server\/function-catalogue\.ts/,
    );
    // A legacy name that is no area scope is fine.
    const harmless = real
      .read(CATALOGUE)
      .replace(
        "vocabulary: SCOPE_MODEL.ALL_SCOPES,",
        'vocabulary: [...SCOPE_MODEL.ALL_SCOPES, "notes:export"],',
      );
    expect(keyAreaFindings(repoWith({ [CATALOGUE]: harmless }))).toEqual([]);
  });
});
