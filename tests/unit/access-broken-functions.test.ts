import path from "node:path";

import { describe, expect, it } from "vitest";

import { accessRegistry } from "@/lib/access/registry";
import {
  accessEffectProblems,
  accessManifestProblems,
  accessRouteProblems,
  principalsModeProblems,
  readAccessRoutes,
  type AccessFunctions,
} from "@/lib/doors/access-checks";
import { nodeSourceFiles } from "@/lib/doors/readers/node-fs";
import type { SourceFiles } from "@/lib/doors/readers/source-files";
import { ACCESS_EXCLUSIONS } from "@/server/access-exclusions";
import { FUNCTIONS } from "@/server/functions.manifest";

/**
 * Broken on purpose: the real manifest and the real source of this Lab with ONE
 * mistake each, one per reason for which the build has to fail (contract 20.2).
 * The unbroken Lab passes the same checks, so each failure comes from its mistake.
 */
const real = nodeSourceFiles(path.resolve(__dirname, "..", ".."));
const DOORS = [
  { name: "the AI door", effect: "cost", modules: ["src/lib/platform/llm"] },
  {
    name: "the mail door",
    effect: "outward",
    modules: ["src/lib/platform/mail"],
  },
] as const;

/** The Lab's own files, with some added or replaced. */
function withFiles(extra: Record<string, string>): SourceFiles {
  return {
    list(dir) {
      const mine = Object.keys(extra)
        .filter((name) => name.startsWith(`${dir}/`))
        .map((name) => name.slice(dir.length + 1));
      return [...new Set([...real.list(dir), ...mine])].sort();
    },
    read: (file) => extra[file.replaceAll("\\", "/")] ?? real.read(file),
  };
}

function problems(
  functions: AccessFunctions,
  files: SourceFiles = real,
  types = Object.keys(accessRegistry.types),
): string[] {
  return [
    ...accessManifestProblems(functions, {
      requireAccess: true,
      registryTypes: types,
    }),
    ...accessRouteProblems({
      functions,
      routes: readAccessRoutes({ files }),
      exclusions: ACCESS_EXCLUSIONS,
    }),
    ...accessEffectProblems(functions, { files, doors: DOORS }),
    ...principalsModeProblems({
      files,
      sessionHelpers: ["src/lib/platform/access.ts"],
    }),
  ];
}
const { getNote, updateNote, summariseNote } = FUNCTIONS;
const screenOnly = {
  rest: { excluded: "a function of this test" },
  mcp: { excluded: "a function of this test" },
};
/** The code of a new function of a test: it exists and does nothing outside. */
const doing = (id: string) =>
  withFiles({
    "src/server/services/extra.ts": `export async function ${id}() { return null; }`,
  });
const only = (found: string[], reason: number, name: string) => {
  expect(found).toEqual([
    expect.stringMatching(new RegExp(`^\\(access ${reason}\\) .*${name}`)),
  ]);
};

describe("a function broken on purpose fails the build", () => {
  it("the Lab as it stands does not", () =>
    expect(problems(FUNCTIONS)).toEqual([]));

  it("1: it does not say what access it needs", () => {
    only(
      problems({
        ...FUNCTIONS,
        updateNote: { ...updateNote, access: undefined },
      }),
      1,
      "updateNote",
    );
  });

  it("2: it costs money, and seeing the thing is enough", () => {
    only(
      problems({
        ...FUNCTIONS,
        summariseNote: {
          ...summariseNote,
          access: { ...summariseNote.access, level: "see" },
        },
      }),
      2,
      "summariseNote",
    );
  });

  it("3: a route file nobody named", () => {
    const files = withFiles({
      "src/app/api/v1/notes/leak/route.ts":
        "export async function GET() { return Response.json({}); }",
    });
    only(problems(FUNCTIONS, files), 3, "GET /api/v1/notes/leak");
  });

  it("3: a second handler in a route file that is known", () => {
    const file = "src/app/api/v1/notes/route.ts";
    only(
      problems(
        FUNCTIONS,
        withFiles({
          [file]: `${real.read(file)}\nexport async function DELETE() { return new Response(); }`,
        }),
      ),
      3,
      "DELETE /api/v1/notes",
    );
  });

  it("4: a type the registry does not know", () => {
    const access = {
      kind: "thing",
      type: "invoice",
      level: "see",
      idParam: "invoiceId",
    } as const;
    only(
      problems(
        {
          ...FUNCTIONS,
          getInvoice: { ...getNote, ...screenOnly, service: "extra", access },
        },
        doing("getInvoice"),
      ),
      4,
      "invoice",
    );
  });

  it("4: a type of the registry nobody can look at", () => {
    only(
      problems(FUNCTIONS, real, [
        ...Object.keys(accessRegistry.types),
        "invoice",
      ]),
      4,
      "invoice",
    );
  });

  it.each(["purgeNote", "transferNote", "shareNote", "decideAccessRequest"])(
    "5: %s without a person at the screen",
    (id) => {
      const access = {
        kind: "thing",
        type: "note",
        level: "change",
        idParam: "noteId",
      } as const;
      only(
        problems(
          {
            ...FUNCTIONS,
            [id]: { ...updateNote, ...screenOnly, service: "extra", access },
          },
          doing(id),
        ),
        5,
        id,
      );
    },
  );

  it("5: it needs the owner, but a key would do", () => {
    const access = {
      kind: "thing",
      type: "note",
      level: "own",
      idParam: "noteId",
    } as const;
    only(
      problems({ ...FUNCTIONS, updateNote: { ...updateNote, access } }),
      5,
      "updateNote",
    );
  });

  it("6: it calls the AI and does not say that this costs", () => {
    only(
      problems({
        ...FUNCTIONS,
        summariseNote: { ...summariseNote, effects: undefined },
      }),
      6,
      "summariseNote",
    );
  });

  it("6: it sends mail through a helper in another file", () => {
    const files = withFiles({
      "src/server/services/tell.ts":
        'import { tell } from "@/server/tell-helper";\nexport async function tellSomebody(actor: unknown) { return tell(actor); }',
      "src/server/tell-helper.ts":
        'import { sendMail } from "@/lib/platform/mail";\nexport const tell = (actor: unknown) => sendMail(actor as never);',
    });
    const access = {
      kind: "thing",
      type: "note",
      level: "use",
      idParam: "noteId",
    } as const;
    only(
      problems(
        {
          ...FUNCTIONS,
          tellSomebody: {
            ...updateNote,
            ...screenOnly,
            service: "tell",
            access,
          },
        },
        files,
      ),
      6,
      "tellSomebody",
    );
  });

  it("7: it writes, and a key that may only read calls it", () => {
    only(
      problems({
        ...FUNCTIONS,
        updateNote: { ...updateNote, scopes: ["read"] },
      }),
      7,
      "updateNote",
    );
  });

  it("8: it builds the caller without saying how he came in", () => {
    const text =
      'import { principalsOf } from "@/lib/platform-client/core/access-list";\nexport const who = (context: never) => principalsOf(context, { productKey: "examplelab" });';
    only(
      problems(FUNCTIONS, withFiles({ "src/server/who.ts": text })),
      8,
      "src/server/who.ts.* without a mode",
    );
  });

  it("8: it takes a caller for a person at the screen on its own", () => {
    const text =
      'import { principalsOf } from "@/lib/platform-client/core/access-list";\nexport const who = (context: never) => principalsOf(context, { productKey: "examplelab", mode: "session" });';
    only(
      problems(FUNCTIONS, withFiles({ "src/server/who.ts": text })),
      8,
      "src/server/who.ts",
    );
  });
});
