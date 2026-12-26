import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { AREAS } from "@/lib/areas";
import {
  accessEffectProblems,
  accessRouteProblems,
  accessWriteProblems,
  principalsModeProblems,
  readAccessRoutes,
  unfilteredAccessProblems,
  whereAccessSpreadProblems,
  writingFunctionsOpenTo,
  type AccessFunctions,
  type OutwardDoor,
} from "@/lib/doors/access-checks";
import {
  buildFunctionCatalogue,
  manifestProblems,
} from "@/lib/doors/catalogue";
import { assertNoManifestProblems } from "@/lib/doors/parity";
import { nodeSourceFiles } from "@/lib/doors/readers/node-fs";
import type { Followers } from "@/lib/access/brain-marks";
import { brainFollowers } from "@/lib/access/hooks";
import * as labPrincipalsFile from "@/lib/access/lab-principals";
import { accessRegistry } from "@/lib/access/registry";
import { TOOL_DEFINITIONS } from "@/lib/mcp/catalog";
import { legacyToolProblems } from "@/lib/mcp/legacy-tools";
import { CALLER_OPTIONS } from "@/lib/platform/access";
import { ACCESS_EXCLUSIONS } from "@/server/access-exclusions";
import { ACCESS_UNFILTERED } from "@/server/access-unfiltered";
import { renderExclusions } from "@/server/exclusions";
import { catalogueInput } from "@/server/function-catalogue";
import {
  FRAME_SERVICES,
  FUNCTIONS,
  INFRASTRUCTURE_ROUTES,
  SCREEN_HELPERS,
  type FunctionEntry,
} from "@/server/functions.manifest";
import {
  parityProblems,
  type ParityManifest,
  type ParitySources,
} from "@/server/parity";
import { noteEnvelope } from "@/server/schemas/notes";

import { labGroupProblems } from "../support/lab-groups-check";
import {
  exportedFunctions,
  readParitySources,
  routeHandlers,
} from "../support/parity-sources";
import {
  importsPeople,
  peopleImportProblems,
  withoutComments,
} from "../support/people-check";
import { registryImportProblems } from "../support/registry-imports";

/**
 * THE PARITY CHECK. Fails the build when the functions manifest and the code
 * drift apart (docs/FRAME.md 5). The fixtures below prove each of the four
 * failure kinds is caught.
 */

const real: ParityManifest = {
  functions: FUNCTIONS,
  frameServices: FRAME_SERVICES,
  screenHelpers: SCREEN_HELPERS,
  infrastructureRoutes: INFRASTRUCTURE_ROUTES,
};

describe("the template", () => {
  it("has parity between services, actions, routes and tools", () => {
    expect(
      parityProblems(real, readParitySources(), {
        requireAccess: true,
        registryTypes: Object.keys(accessRegistry.types),
      }),
    ).toEqual([]);
  });

  it("legacy tools kept as their own entries (legacyOf) follow their tool's function (check 35e)", () => {
    expect(legacyToolProblems(TOOL_DEFINITIONS, FUNCTIONS)).toEqual([]);
  });

  it("docs/EXCLUSIONS.md is the rendering of the manifest (run `npm run docs:exclusions`)", () => {
    const file = readFileSync(
      path.resolve(__dirname, "..", "..", "docs", "EXCLUSIONS.md"),
      "utf8",
    ).replace(/\r\n/g, "\n");
    expect(file).toBe(renderExclusions());
  });

  it("reads every /api/v1 handler with the function it opens", () => {
    const routes = readParitySources()
      .routes.map((r) => `${r.method} ${r.path} ${r.opens}`)
      .sort();
    expect(routes).toEqual([
      "DELETE /api/v1/notes/{noteId} deleteNote",
      "DELETE /api/v1/notes/{noteId}/sections/{sectionId} deleteNoteSection",
      "GET /api/v1/functions.json null",
      "GET /api/v1/notes listNotes",
      "GET /api/v1/notes/{noteId} getNote",
      "GET /api/v1/notes/{noteId}/sections listNoteSections",
      "GET /api/v1/notes/{noteId}/sections/{sectionId} getNoteSection",
      "GET /api/v1/openapi.json null",
      "PATCH /api/v1/notes/{noteId} updateNote",
      "PATCH /api/v1/notes/{noteId}/sections/{sectionId} updateNoteSection",
      "POST /api/v1/notes createNote",
      "POST /api/v1/notes/{noteId}/sections createNoteSection",
      "POST /api/v1/notes/{noteId}/summarise summariseNote",
      "POST /api/v1/worker/expire-notes expireNotes",
    ]);
  });
});

/**
 * `tests/access-migration/open-writes.ts` belongs to the Lab, so nothing but this
 * holds it: with a type that writes, the marks come before the writes open, and
 * the map is asked where the old code wrote.
 */
function openingProblems(followers: Followers, source: string): string[] {
  if (!Object.values(followers).some((one) => one.entriesOf !== undefined))
    return [];
  const text = withoutComments(source);
  const marks = text.search(/\bmarkAfterMove\s*\(/);
  const opens = text.search(/\bmaintenance\s*\.\s*open\s*\(/);
  return marks !== -1 && marks < opens && /\bbrainMapProblem\s*\(/.test(text)
    ? []
    : [
        "a type writes into The Brain, but open-writes does not mark what the old code wrote",
      ];
}

/**
 * Something made from things is judged by them (`madeFrom`, or `sources` in the
 * registry), but a change of a source marks it only when the follower of the
 * source names it in `alsoMark`. Which one that is only the Lab knows; that
 * nobody does it at all is a mistake for certain. What lies INSIDE a thing comes
 * from the registry and needs no line.
 */
function madeFromProblems(
  followers: Followers,
  withSources: readonly string[],
): string[] {
  const names = (self: string) =>
    Object.entries(followers).some(
      ([name, { alsoMark }]) => name !== self && alsoMark !== undefined,
    );
  return Object.entries(followers)
    .filter(
      ([name, one]) =>
        one.entriesOf !== undefined &&
        (one.madeFrom !== undefined || withSources.includes(name)) &&
        !names(name),
    )
    .map(
      ([name]) =>
        `${name} is made from other things and written into The Brain, but no follower names it in alsoMark: it would stay there when a source is narrowed`,
    );
}

/**
 * That SOME follower names it says nothing about the right one. `madeFromGaps`
 * asks on real rows, so a Lab with such a thing has to call it in `tests/db`: with
 * its own `brainFollowers`, and with the type in the same file.
 */
function madeFromProofProblems(
  followers: Followers,
  withSources: readonly string[],
  databaseTests: readonly string[],
): string[] {
  const proofs = databaseTests
    .map(withoutComments)
    .filter((text) =>
      /\bmadeFromGaps\s*\(\s*\w+\s*,\s*brainFollowers\b/.test(text),
    );
  return Object.entries(followers)
    .filter(
      ([name, one]) =>
        one.entriesOf !== undefined &&
        (one.madeFrom !== undefined || withSources.includes(name)) &&
        !proofs.some((text) => new RegExp(`["'\`]${name}["'\`]`).test(text)),
    )
    .map(
      ([name]) =>
        `${name} is made from other things and written into The Brain, but no test in tests/db asks madeFromGaps (tests/support/made-from-check.ts) about it`,
    );
}

/** The access lists (Dev #453): what `src/lib/doors/door-contract.md` checks, on this Lab. */
describe("the access checks", () => {
  const files = nodeSourceFiles(path.resolve(__dirname, "..", ".."));
  const doors: OutwardDoor[] = [
    {
      name: "the AI door",
      effect: "cost",
      modules: [
        "src/lib/platform/llm",
        "src/lib/platform/media",
        "src/lib/platform/embeddings",
      ],
      harmless: ["purposeFor", "safeNumber"],
    },
    {
      name: "the mail door",
      effect: "outward",
      modules: ["src/lib/platform/mail", "src/lib/platform/customer-mail"],
    },
    {
      name: "the notification door",
      effect: "outward",
      modules: ["src/lib/notifications/core"],
    },
  ];
  const tables = Object.entries(accessRegistry.types).map(
    ([type, { table }]) => ({
      type,
      table,
      model: { notes: "note", note_sections: "noteSection" }[table] ?? null,
    }),
  );
  const withoutLine = (problem: string) => problem.replace(/:\d+:/, ":");

  it("every handler belongs to a function or is excluded with a reason", () => {
    expect(
      accessRouteProblems({
        functions: FUNCTIONS,
        routes: readAccessRoutes({ files }),
        exclusions: ACCESS_EXCLUSIONS,
      }),
    ).toEqual([]);
  });

  it("a function that costs money or acts outside says so", () => {
    expect(accessEffectProblems(FUNCTIONS, { files, doors })).toEqual([]);
    const silent: AccessFunctions = {
      ...FUNCTIONS,
      summariseNote: { ...FUNCTIONS.summariseNote, effects: undefined },
    };
    expect(accessEffectProblems(silent, { files, doors })).toEqual([
      expect.stringContaining("summariseNote"),
    ]);
  });

  it("only the caller helper builds a person at a screen", () => {
    expect(
      principalsModeProblems({
        files,
        sessionHelpers: ["src/lib/platform/access.ts"],
      }),
    ).toEqual([]);
    const users = files
      .list("src")
      .filter(
        (file) =>
          /\.tsx?$/.test(file) &&
          /\bpersonCaller\(/.test(files.read(`src/${file}`)),
      );
    expect(users.map((file) => file.replaceAll("\\", "/")).sort()).toEqual([
      "lib/api-auth.ts",
      "lib/platform/access.ts",
      "lib/rbac.ts",
      "server/access/service.ts",
    ]);
  });

  it("only the platform's two deletions touch the lists beside the shared code", () => {
    const only =
      "only writeAccess and reconcileAccess of the shared code do that";
    expect(
      [...new Set(accessWriteProblems({ files }).map(withoutLine))].sort(),
    ).toEqual([
      `(guard write) src/server/services/platform-delete-member.ts: writes accessBlocked; ${only}`,
      `(guard write) src/server/services/platform-delete-member.ts: writes accessEntry; ${only}`,
      `(guard write) src/server/services/platform-delete.ts: writes accessBlocked; ${only}`,
      `(guard write) src/server/services/platform-delete.ts: writes accessEntry; ${only}`,
    ]);
  });

  it("no query on a thing goes without the rule, and the rule is never spread", () => {
    expect(tables.map(({ model }) => model)).not.toContain(null);
    expect(whereAccessSpreadProblems({ files })).toEqual([]);
    expect(
      unfilteredAccessProblems({ files, tables, allowed: ACCESS_UNFILTERED }),
    ).toEqual([]);
    const {
      "src/server/services/platform-export.ts#exportOrganisation": dropped,
      ...rest
    } = ACCESS_UNFILTERED;
    expect(dropped).toBeTruthy();
    expect(
      unfilteredAccessProblems({ files, tables, allowed: rest }),
    ).toContainEqual(expect.stringContaining("exportOrganisation"));
  });

  it("a key that may only read opens no writing function", () => {
    expect(writingFunctionsOpenTo(FUNCTIONS, ["read"])).toEqual([]);
  });

  it("nothing a browser reaches asks who else sees a thing, or acts as the Lab itself", () => {
    const sources = Object.fromEntries(
      files
        .list("src")
        .map((file) => `src/${file.replaceAll("\\", "/")}`)
        .filter((file) => /\.[cm]?[jt]sx?$/.test(file))
        .map((file) => [file, files.read(file)]),
    );
    // The rule finds the one import that is right to be there.
    expect(importsPeople(sources["src/lib/access/load.ts"])).toBe(true);
    expect(peopleImportProblems(sources)).toEqual([]);
    const page = "src/app/(app)/page.tsx";
    expect(
      peopleImportProblems({
        ...sources,
        [page]: `import { whoHears } from "@/lib/access/people";\n${sources[page]}`,
      }),
    ).toEqual([expect.stringContaining(page)]);
  });

  it("the registry reaches nothing that is for the server alone, however far away", () => {
    const sources = Object.fromEntries(
      files
        .list("src")
        .map((file) => `src/${file.replaceAll("\\", "/")}`)
        .filter((file) => /\.[cm]?[jt]sx?$/.test(file))
        .map((file) => [file, files.read(file)]),
    );
    expect(registryImportProblems(sources)).toEqual([]);
    const hooks = "src/lib/access/hooks.ts";
    const [registry, follows] = [
      "src/lib/access/registry.ts",
      "src/lib/access/public-follows.ts",
    ];
    const withLine = (file: string, line: string) =>
      registryImportProblems({
        ...sources,
        [file]: `${line}\n${sources[file]}`,
      });
    for (const [file, line] of [
      [registry, `import { openToPublic } from "@/lib/access/public-switch";`],
      [
        hooks,
        `import {\n  type PublicSwitch,\n  switchPublic,\n} from "./public-switch";`,
      ],
      [hooks, `export * from "@/lib/access/public-switch";`],
      [hooks, `import { withAccessTx } from "@/lib/access/executor";`],
    ] as const)
      expect(withLine(file, line), line).toEqual([
        expect.stringContaining(`${registry}`),
      ]);
    // Two steps away, and what leaves nothing behind when the code runs.
    expect(
      registryImportProblems({
        ...sources,
        [hooks]: `import { publicFollows } from "@/lib/access/public-follows";\n${sources[hooks]}`,
        [follows]: `import "server-only";\n${sources[follows]}`,
      }),
    ).toEqual([expect.stringContaining(`${hooks} > ${follows} > server-only`)]);
    for (const line of [
      `import type { PublicSwitch } from "@/lib/access/public-switch";`,
      `import { type PublicSwitch } from "@/lib/access/public-switch";`,
      `import { publicFollows } from "@/lib/access/public-follows";`,
    ])
      expect(withLine(hooks, line), line).toEqual([]);
  });

  it("a Lab that offers its groups in the search also guards them, and machines carry one list of names", () => {
    expect(
      labGroupProblems(labPrincipalsFile, {
        registry: accessRegistry,
        options: CALLER_OPTIONS,
      }),
    ).toEqual([]);
    expect(
      labGroupProblems({ labGroups: () => [] }, { registry: {}, options: {} }),
    ).toHaveLength(3);
  });

  it("every type says what happens to it when its owner is erased", () => {
    for (const type of Object.values(accessRegistry.types)) {
      expect(type.retention, `${type.name}: retention`).toBeDefined();
      expect(
        type.offboardingFacts,
        `${type.name}: offboardingFacts`,
      ).toBeDefined();
    }
  });

  it("what is made from things is marked with them", () => {
    const withSources = Object.values(accessRegistry.types)
      .filter(({ sources }) => sources !== undefined)
      .map(({ name }) => name);
    expect(madeFromProblems(brainFollowers, withSources)).toEqual([]);

    const writes = {
      addressesOf: async () => [],
      entriesOf: async () => [],
    };
    const report = { ...writes, madeFrom: async () => [] };
    const red = [expect.stringContaining("report is made from")];
    expect(madeFromProblems({ note: writes, report }, [])).toEqual(red);
    expect(
      madeFromProblems({ note: writes, report: writes }, ["report"]),
    ).toEqual(red);
    const note = { ...writes, alsoMark: async () => [] };
    expect(madeFromProblems({ note, report }, [])).toEqual([]);
    expect(
      madeFromProblems(
        { note: writes, report: { ...report, entriesOf: undefined } },
        [],
      ),
    ).toEqual([]);
  });

  it("what is made from things is proven on real rows to be marked with each of them", () => {
    const withSources = Object.values(accessRegistry.types)
      .filter(({ sources }) => sources !== undefined)
      .map(({ name }) => name);
    const databaseTests = files
      .list("tests/db")
      .filter((file) => file.endsWith(".test.ts"))
      .map((file) => files.read(`tests/db/${file}`));
    expect(databaseTests.length).toBeGreaterThan(0);
    expect(
      madeFromProofProblems(brainFollowers, withSources, databaseTests),
    ).toEqual([]);

    const writes = {
      addressesOf: async () => [],
      entriesOf: async () => [],
    };
    const report = { ...writes, madeFrom: async () => [] };
    const asked =
      'const ref = { type: "report", id };\nexpect(await madeFromGaps(sql, brainFollowers, ref)).toEqual([]);';
    const red = [expect.stringContaining("report is made from")];
    for (const [followers, sources] of [
      [{ note: writes, report }, []],
      [{ note: writes, report: writes }, ["report"]],
    ] as [Followers, string[]][]) {
      expect(madeFromProofProblems(followers, sources, [asked])).toEqual([]);
      for (const tests of [
        [],
        // The example of the template is about followers of its own.
        databaseTests,
        [asked.replace("brainFollowers", "others")],
        [asked.replace("expect(", "// expect(")],
        [asked.replace("report", "digest")],
        // The type in one file and the call in another prove nothing together.
        asked.split("\n"),
      ])
        expect(madeFromProofProblems(followers, sources, tests)).toEqual(red);
    }
    expect(madeFromProofProblems({ note: writes }, [], [])).toEqual([]);
    expect(
      madeFromProofProblems(
        { report: { ...report, entriesOf: undefined } },
        [],
        [],
      ),
    ).toEqual([]);
  });

  it("a Lab that writes into The Brain marks what its old code wrote before the writes open", () => {
    const opening = files.read("tests/access-migration/open-writes.ts");
    expect(openingProblems(brainFollowers, opening)).toEqual([]);

    const writes: Followers = {
      note: { addressesOf: async () => [], entriesOf: async () => [] },
    };
    expect(openingProblems(writes, opening)).toEqual([]);
    const red = [expect.stringContaining("does not mark")];
    for (const [call, instead] of [
      ["await markAfterMove(config, org)", "{ ok: true, says: '' }"],
      ["await markAfterMove(config, org)", "said; // markAfterMove(config)"],
      ["brainMapProblem(config)", "null"],
    ]) {
      const without = opening.replace(call, () => instead);
      expect(without).not.toBe(opening);
      expect(openingProblems(writes, without)).toEqual(red);
      expect(openingProblems({}, without)).toEqual([]);
    }
    const tooLate = opening
      .replace("await config.maintenance.open(org);", "")
      .replace(
        "const brain = await",
        () => "await config.maintenance.open(org);\n  const brain = await",
      );
    expect(openingProblems(writes, tooLate)).toEqual(red);
  });
});

describe("areas and the function catalogue (#495)", () => {
  it("every function has an area and the catalogue is valid", () => {
    expect(manifestProblems(catalogueInput())).toEqual([]);
    expect(() => assertNoManifestProblems(catalogueInput())).not.toThrow();
  });

  it("every declared area has at least one function, and every function a declared area", () => {
    const ids = AREAS.map((area) => area.id as string);
    for (const [id, fn] of Object.entries(FUNCTIONS)) {
      expect(ids, id).toContain(fn.area);
    }
    for (const id of ids) {
      expect(
        Object.values(FUNCTIONS).some((fn) => fn.area === id),
        id,
      ).toBe(true);
    }
  });

  it("lists the machine functions with their area, scopes and titles; screen-only and worker ones stay out", () => {
    const catalogue = buildFunctionCatalogue(catalogueInput());
    expect(catalogue).toMatchObject({
      catalogue: 1,
      product: "examplelab",
      name: "ExampleLab",
      baseScopes: ["read", "write"],
    });
    expect(catalogue.areas.map((area) => area.id)).toEqual(["notes", "keys"]);
    expect(catalogue.scopes).toEqual([
      {
        name: "notes:delete",
        title: {
          en: "Move notes to the trash",
          de: "Notizen in den Papierkorb legen",
        },
        dangerous: true,
        grantable: true,
      },
      {
        name: "notes:summarise",
        title: {
          en: "Summarise notes with AI",
          de: "Notizen mit KI zusammenfassen",
        },
        dangerous: true,
        grantable: true,
      },
    ]);
    expect(
      catalogue.functions.map((fn) => [fn.id, fn.area, fn.scopes.join(" ")]),
    ).toEqual([
      ["createNote", "notes", "write"],
      ["createNoteSection", "notes", "write"],
      ["deleteNote", "notes", "write notes:delete"],
      ["deleteNoteSection", "notes", "write notes:delete"],
      ["getNote", "notes", "read"],
      ["getNoteSection", "notes", "read"],
      ["listNoteSections", "notes", "read"],
      ["listNotes", "notes", "read"],
      ["summariseNote", "notes", "read notes:summarise"],
      ["updateNote", "notes", "write"],
      ["updateNoteSection", "notes", "write"],
    ]);
    expect(catalogue.functions.find((fn) => fn.id === "listNotes")).toEqual({
      id: "listNotes",
      area: "notes",
      title: { en: "List notes", de: "Notizen auflisten" },
      scopes: ["read"],
      rest: { method: "GET", path: "/api/v1/notes" },
      mcp: { tool: "examplelab_list_notes" },
    });
  });

  it("fails for a function without an area, an unknown area and an area that collides with a scope", () => {
    const input = catalogueInput();
    const functions = {
      ...input.functions,
      lost: { ...FUNCTIONS.listNotes, area: undefined },
      stray: { ...FUNCTIONS.listNotes, area: "elsewhere" },
    };
    expect(manifestProblems({ ...input, functions })).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/function lost has no area/),
        expect.stringMatching(
          /function stray names the unknown area "elsewhere"/,
        ),
      ]),
    );
    expect(
      manifestProblems({
        ...input,
        vocabulary: [...input.vocabulary, "notes:write"],
        scopes: {
          ...input.scopes,
          "notes:write": {
            title: { en: "Write notes", de: "Notizen schreiben" },
          },
        },
      }),
    ).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /area "notes" collides with the existing scope "notes:write"/,
        ),
      ]),
    );
  });
});

/* -------------------------------------------------------------- fixtures */

const entry = (over: Partial<FunctionEntry> = {}): FunctionEntry => ({
  service: "things",
  area: "notes",
  scopes: ["read"],
  screen: { action: "listThingsAction" },
  rest: {
    method: "GET",
    path: "/api/v1/things",
    summary: "List",
    response: noteEnvelope,
  },
  mcp: { tool: "demo_list_things" },
  ...over,
});

const manifest = (
  functions: Record<string, FunctionEntry>,
): ParityManifest => ({
  functions,
  frameServices: {},
  screenHelpers: {},
  infrastructureRoutes: [],
});

const sources = (over: Partial<ParitySources> = {}): ParitySources => ({
  services: { things: ["listThings"] },
  actions: ["listThingsAction"],
  pages: ["/things"],
  routes: [{ method: "GET", path: "/api/v1/things", opens: "listThings" }],
  tools: [
    {
      name: "demo_list_things",
      scopes: ["read"],
      call: { method: "GET", path: "/api/v1/things?limit=5" },
    },
  ],
  ...over,
});

describe("parityProblems on fixtures", () => {
  it("a consistent fixture has no problem", () => {
    expect(
      parityProblems(manifest({ listThings: entry() }), sources()),
    ).toEqual([]);
  });

  it("(i) a service export missing from the manifest", () => {
    const problems = parityProblems(
      manifest({ listThings: entry() }),
      sources({ services: { things: ["listThings", "purgeThings"] } }),
    );
    expect(problems).toEqual([
      "(i) service things.purgeThings is not in the functions manifest",
    ]);
  });

  it("(ii) an entry pointing at a route, tool, action or page that does not exist", () => {
    const problems = parityProblems(
      manifest({ listThings: entry({ screen: { page: "/gone" } }) }),
      sources({ routes: [], tools: [], actions: [] }),
    );
    expect(problems).toEqual([
      "(ii) listThings: page /gone does not exist",
      "(ii) listThings: route GET /api/v1/things does not exist",
      "(ii) listThings: tool demo_list_things does not exist",
    ]);
    expect(
      parityProblems(
        manifest({ listThings: entry() }),
        sources({ actions: [] }),
      ),
    ).toEqual(["(ii) listThings: action listThingsAction does not exist"]);
  });

  it("(iii) a route, tool or action that the manifest does not know", () => {
    const problems = parityProblems(
      manifest({ listThings: entry() }),
      sources({
        routes: [
          { method: "GET", path: "/api/v1/things", opens: "listThings" },
          { method: "POST", path: "/api/v1/things", opens: "createThing" },
        ],
        tools: [
          {
            name: "demo_list_things",
            scopes: ["read"],
            call: { method: "GET", path: "/api/v1/things" },
          },
          { name: "demo_secret", scopes: ["read"], call: null },
        ],
        actions: ["listThingsAction", "sneakyAction"],
      }),
    );
    expect(problems).toEqual([
      "(iii) route POST /api/v1/things is not in the functions manifest",
      "(iii) tool demo_secret is not in the functions manifest",
      "(iii) action sneakyAction is not in the functions manifest",
    ]);
  });

  it("(iv) a door missing without an excluded reason", () => {
    const missing = { ...entry() } as Partial<FunctionEntry>;
    delete missing.mcp;
    const problems = parityProblems(
      manifest({ listThings: missing as FunctionEntry }),
      sources({ tools: [] }),
    );
    expect(problems).toEqual([
      "(iv) listThings: no mcp door and no excluded reason",
    ]);
    const blank = parityProblems(
      manifest({ listThings: entry({ mcp: { excluded: "  " } }) }),
      sources({ tools: [] }),
    );
    expect(blank).toEqual([
      "(iv) listThings: mcp is excluded without a reason",
    ]);
  });

  it("a tool whose scopes or call differ from the manifest, and a route that opens the wrong function", () => {
    const problems = parityProblems(
      manifest({ listThings: entry() }),
      sources({
        routes: [
          { method: "GET", path: "/api/v1/things", opens: "deleteThings" },
        ],
        tools: [
          {
            name: "demo_list_things",
            scopes: ["write"],
            call: { method: "GET", path: "/api/v1/other" },
          },
        ],
      }),
    );
    expect(problems).toEqual([
      '(ii) listThings: route GET /api/v1/things opens the door for "deleteThings", not "listThings"',
      "listThings: tool demo_list_things declares scopes [write], the manifest [read]",
      "listThings: tool demo_list_things calls GET /api/v1/other, not GET /api/v1/things",
    ]);
  });

  it("worker routes live under /api/v1/worker/ and have no tool", () => {
    const problems = parityProblems(
      manifest({ listThings: entry({ trigger: "worker" }) }),
      sources(),
    );
    expect(problems).toEqual([
      "listThings: a worker route lives under /api/v1/worker/",
      "listThings: a worker-triggered function is REST only; exclude its MCP door",
    ]);
  });
});

describe("the source readers", () => {
  it("find exported functions and ignore everything else", () => {
    expect(
      exportedFunctions(
        "export async function a() {}\nexport function b() {}\nexport const c = 1;\nfunction d() {}",
      ),
    ).toEqual(["a", "b"]);
  });

  it("pair each handler with the function it opens", () => {
    const src =
      'export async function GET(request: Request) {\n  await openMachineDoor(request, "listThings");\n}\n' +
      "export async function POST(request: Request) {\n  await requireApiKey(request);\n}\n";
    expect(routeHandlers(src, "/api/v1/things")).toEqual([
      { method: "GET", path: "/api/v1/things", opens: "listThings" },
      { method: "POST", path: "/api/v1/things", opens: null },
    ]);
  });
});
