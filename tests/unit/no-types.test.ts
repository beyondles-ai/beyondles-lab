import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import ts from "typescript";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { unfilteredAccessProblems } from "@/lib/doors/access-checks";
import { memorySourceFiles } from "@/lib/doors/readers/source-files";
import {
  defineAccessRegistry,
  type ThingType,
} from "@/lib/platform-client/core/access-list";

import { FRAME_FILES } from "../../scripts/support/frame-manifest.mjs";
import { nothingToMoveProblem } from "../access-kit/nothing-to-move";
import {
  MESSAGES,
  current,
  inHtml,
  intlServer,
  renderPage,
  type TestLocale,
} from "../support/render-page";
import { settled } from "../support/settled";

/**
 * A Lab without any listed type (Dev #453): it has only settings, events or
 * counts, and still carries the frame. The registry it writes is the form that
 * `src/lib/access/registry.ts` describes.
 */
const EMPTY_REGISTRY = `
import { ADMIN_LIKE_GROUPS } from "@/lib/access/lab-principals";
import { LAB_KEY } from "@/lib/lab";
import { defineAccessRegistry } from "@/lib/platform-client/core/access-list";

export const accessRegistry = defineAccessRegistry({
  productKey: LAB_KEY,
  adminLikeGroups: ADMIN_LIKE_GROUPS,
  types: {},
});

export type AccessType = string;

export const SHARED_BEFORE_THE_LISTS: Partial<Record<AccessType, string>> = {};
`;

vi.mock("react", async (original) =>
  (await import("../support/settled")).keepingState(
    await original<typeof import("react")>(),
  ),
);
vi.mock("next-intl/server", () => intlServer);
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => undefined }),
}));
vi.mock("@/lib/rbac", () => ({ requireAccess: async () => ({}) }));
vi.mock("@/lib/access/registry", async () => {
  const { defineAccessRegistry } =
    await import("@/lib/platform-client/core/access-list");
  return {
    accessRegistry: defineAccessRegistry({ productKey: "testlab", types: {} }),
  };
});

const ROOT = path.resolve(__dirname, "../..");
const REGISTRY = "src/lib/access/registry.ts";

/** Every file of the frame that works with the lists. A new one is here by itself. */
const accessFiles = (): string[] => [
  ...FRAME_FILES.filter((file: string) =>
    /^src\/(lib\/access|app\/api\/(platform\/)?access)\//.test(file),
  ),
  ...readdirSync(path.join(ROOT, "src/components/access")).map(
    (file) => `src/components/access/${file}`,
  ),
  "src/app/(app)/trash/page.tsx",
];

/** The compiler of the Lab over its real files, with another text for one of them. */
function programWith(file: string, text: string, roots: string[]): ts.Program {
  const { options } = ts.parseJsonConfigFileContent(
    ts.readConfigFile(path.join(ROOT, "tsconfig.json"), ts.sys.readFile).config,
    { ...ts.sys, readDirectory: () => [] },
    ROOT,
  );
  const host = ts.createCompilerHost(options);
  const same = (name: string): boolean =>
    path.relative(path.join(ROOT, file), path.resolve(name)) === "";
  const { getSourceFile, readFile } = host;
  host.readFile = (name) => (same(name) ? text : readFile(name));
  host.getSourceFile = (name, version, ...rest) =>
    same(name)
      ? ts.createSourceFile(name, text, version, true)
      : getSourceFile(name, version, ...rest);
  return ts.createProgram(
    roots.map((root) => path.join(ROOT, root)),
    { ...options, incremental: false, noEmit: true },
    host,
  );
}

describe("the frame files over a registry with no type", () => {
  it("compile, and the registry too", { timeout: 180_000 }, () => {
    const roots = [REGISTRY, ...accessFiles()];
    expect(roots.length).toBeGreaterThan(15);
    const program = programWith(REGISTRY, EMPTY_REGISTRY, roots);
    const problems = roots.flatMap((root) => {
      const source = program.getSourceFile(
        path.join(ROOT, root).replaceAll("\\", "/"),
      );
      if (source === undefined) return [`${root}: not in the program`];
      if (root === REGISTRY) expect(source.text).toBe(EMPTY_REGISTRY);
      return [
        ...program.getSyntacticDiagnostics(source),
        ...program.getSemanticDiagnostics(source),
      ].map(
        ({ messageText }) =>
          `${root}: ${ts.flattenDiagnosticMessageText(messageText, " ")}`,
      );
    });
    expect(problems).toEqual([]);
  });

  it("is the form the registry describes", () => {
    const written = readFileSync(path.join(ROOT, REGISTRY), "utf8");
    expect(written).toContain("`types: {}`");
    expect(written).toContain("`export type AccessType = string;`");
  });
});

describe.each(["en", "de"] as TestLocale[])(
  "the screens of a Lab with no type (%s)",
  (locale) => {
    const asked = vi.fn();
    beforeEach(() => {
      current.locale = locale;
      asked.mockReset();
      vi.stubGlobal("fetch", asked);
    });

    it("have no trash in the sidebar", async () => {
      const { labNavGroups } = await import("@/lib/lab-nav");
      const items = (await labNavGroups(true)).flatMap(({ items }) => items);
      expect(items.map(({ href }) => href)).toContain("/settings");
      expect(items.map(({ href }) => href)).not.toContain("/trash");
    });

    it("show an empty trash to somebody who types the address", async () => {
      const { default: TrashPage } = await import("@/app/(app)/trash/page");
      const { html } = await settled(() => renderPage(TrashPage()));
      expect(html).toContain('aria-busy="false"');
      expect(html).toContain(inHtml(MESSAGES[locale].share.access.trash.empty));
      expect(asked).not.toHaveBeenCalled();
    });
  },
);

it("a screen without lists asks for no owner", async () => {
  const asked = vi.fn();
  vi.stubGlobal("fetch", asked);
  const { ThingOwners } = await import("@/components/access/access-client");
  const { html } = await settled(() =>
    renderPage(
      createElement(
        ThingOwners,
        { things: [] } as unknown as Parameters<typeof ThingOwners>[0],
        "Counts",
      ),
    ),
  );
  expect(html).toContain("Counts");
  expect(asked).not.toHaveBeenCalled();
});

/** Why this Lab has no list. Written once and handed to the check and to the access kit alike. */
const NO_TABLES =
  "This Lab holds settings and counts, and no thing of a person.";

describe("the one written reason", () => {
  const files = memorySourceFiles({
    "src/server/services/counts.ts":
      'import { db } from "@/lib/db";\nexport const count = () => db.event.count({ where: { day: 1 } });',
  });
  const table = { type: "event", table: "events", model: "event" };
  const checked = (tables: (typeof table)[], noTables?: string) =>
    unfilteredAccessProblems({ files, tables, allowed: {}, noTables });
  const counted = (types: Record<string, ThingType>, noTables?: string) =>
    nothingToMoveProblem({
      registry: defineAccessRegistry({ productKey: "testlab", types }) as never,
      noTables,
    } as Parameters<typeof nothingToMoveProblem>[0]);

  it("is enough for a Lab without a type, in both places", () => {
    expect(checked([], NO_TABLES)).toEqual([]);
    expect(counted({}, NO_TABLES)).toBeNull();
  });

  it.each([undefined, "", "none"])(
    "an empty registry with the reason %j is a mistake",
    (reason) => {
      expect(checked([], reason)).toHaveLength(1);
      expect(counted({}, reason)).not.toBeNull();
    },
  );

  it("switches nothing off for a Lab with a type", () => {
    const problems = checked([table], NO_TABLES);
    expect(problems).toContainEqual(
      expect.stringContaining("noTables says that there is no table"),
    );
    // The query without the rule is found all the same.
    expect(problems).toContainEqual(expect.stringContaining("counts.ts"));
    expect(
      counted(
        {
          event: {
            table: "events",
            columns: "camel",
            titleColumn: null,
            usable: false,
            link: (id) => `/events/${id}`,
            labels: { en: "Event", de: "Termin" },
            retention: "deletable",
          },
        },
        NO_TABLES,
      ),
    ).toContain("noTables");
  });
});
