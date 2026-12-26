import { createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { unfilteredAccessProblems } from "@/lib/doors/access-checks";
import { memorySourceFiles } from "@/lib/doors/readers/source-files";
import { defineAccessRegistry } from "@/lib/platform-client/core/access-list";

import {
  FIXTURE_TABLES,
  FIXTURE_TYPES,
  catalogueRules,
} from "../support/fixture-registry";
import {
  MESSAGES,
  current,
  inHtml,
  renderPage,
  type TestLocale,
} from "../support/render-page";
import { settled } from "../support/settled";

/**
 * What a Lab gets that keeps things by law, or has rows of a catalogue (Dev
 * #453, N27 and N37), without a database. The real routes, nights and deletions
 * over the same types: tests/db/catalogue-rows.db.test.ts.
 */
vi.mock("react", async (original) =>
  (await import("../support/settled")).keepingState(
    await original<typeof import("react")>(),
  ),
);
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => undefined }),
}));
const registry = vi.hoisted(() => ({
  types: {} as Record<string, unknown>,
}));
vi.mock("@/lib/access/registry", () => ({ accessRegistry: registry }));

const defined = (types: Record<string, unknown>) =>
  defineAccessRegistry({ productKey: "testlab", types: types as never }).types;

beforeEach(() => {
  registry.types = defined(FIXTURE_TYPES);
});

describe("the trash of a Lab that keeps things", () => {
  it("has the kept course, and not the document that cannot be deleted", async () => {
    const { hasTrash, trashTypes } =
      await import("@/components/access/trash-types");
    expect(trashTypes()).toEqual(["course", "kept_course"]);
    expect(hasTrash()).toBe(true);
  });

  it("is not there at all when nothing can be deleted", async () => {
    registry.types = defined({ kept_document: FIXTURE_TYPES.kept_document });
    const { hasTrash } = await import("@/components/access/trash-types");
    expect(hasTrash()).toBe(false);
  });

  describe.each(["en", "de"] as TestLocale[])(
    "on the screen (%s)",
    (locale) => {
      const words = MESSAGES[locale].share.access.trash;
      const show = async (over: object) => {
        vi.stubGlobal("fetch", async () =>
          Response.json({
            success: true,
            data: {
              items: [
                {
                  ref: { type: "kept_course", id: "1" },
                  title: "Fire safety",
                  ownerName: null,
                  deletedByName: null,
                  deletedAt: "2026-12-01T10:00:00Z",
                  purgeAfter: null,
                  canRestore: true,
                  canPurge: false,
                  waitsForOwner: false,
                  ...over,
                },
              ],
              nextCursor: null,
            },
          }),
        );
        const { TrashList } = await import("@/components/access/trash-list");
        const { html } = await settled(() =>
          renderPage(
            createElement(TrashList, { types: ["kept_course"] as never }),
          ),
        );
        expect(html).toContain("Fire safety");
        return html;
      };
      /** The words in front of the day. */
      const promise = inHtml(words.purgeOn.split("{date}")[0]!);
      beforeEach(() => {
        current.locale = locale;
      });

      it("says that it is kept, promises no day and offers no erasing", async () => {
        const html = await show({ kept: true });
        expect(html).toContain(inHtml(words.kept));
        expect(html).toContain(inHtml(words.restore));
        expect(html).not.toContain(promise);
        expect(html).not.toContain(inHtml(words.purge));
      });

      it("attack: also when an answer brings a day and the button along", async () => {
        const html = await show({
          kept: true,
          canPurge: true,
          waitsForOwner: true,
          purgeAfter: "2027-01-05T10:00:00Z",
        });
        expect(html).toContain(inHtml(words.kept));
        expect(html).not.toContain(promise);
        expect(html).not.toContain("2027");
        expect(html).not.toContain(inHtml(words.purge));
        expect(html).not.toContain(inHtml(words.schedule));
      });

      it("a thing that is not kept has its day and the button", async () => {
        const html = await show({
          canPurge: true,
          purgeAfter: "2027-01-05T10:00:00Z",
        });
        expect(html).toContain(promise);
        expect(html).toContain("2027");
        expect(html).toContain(inHtml(words.purge));
        expect(html).not.toContain(inHtml(words.kept));
      });
    },
  );
});

describe("the catalogue in the code of a Lab", () => {
  const FILE = "src/server/services/courses.ts";
  const table = {
    type: "course",
    table: FIXTURE_TABLES.course,
    model: "course",
  };
  const checked = (body: string, allowed: Record<string, string> = {}) =>
    unfilteredAccessProblems({
      files: memorySourceFiles({
        [FILE]: `import { db } from "@/lib/db";\nimport { whereAccess } from "@/lib/platform-client/core/access-list";\n${body}`,
      }),
      tables: [table],
      allowed,
    });
  const catalogue = `export const catalogue = () => db.course.findMany({ where: { organisationId: null } });`;
  const reason = {
    [`${FILE}#catalogue`]:
      "Rows without an organisation are a catalogue for every customer: no owner, no list.",
  };

  it("its own query is found until it stands in ACCESS_UNFILTERED with a reason", () => {
    expect(checked(catalogue)).toEqual([expect.stringContaining(FILE)]);
    expect(checked(catalogue, reason)).toEqual([]);
  });

  it("the listed courses beside it need the rule all the same", () => {
    const own = (where: string) =>
      `${catalogue}\nexport const own = (org: string, caller: never) => db.course.findMany({ where: ${where} });`;
    expect(
      checked(own(`{ AND: [whereAccess(org, caller, "see")] }`), reason),
    ).toEqual([]);
    for (const open of [
      `{ organisationId: org }`,
      `{ OR: [{ organisationId: null }, whereAccess(org, caller, "see")] }`,
    ])
      expect(checked(own(open), reason)).toEqual([
        expect.stringContaining("own"),
      ]);
  });
});

it("the rules of a table with a catalogue are written for exactly that table", () => {
  const sql = catalogueRules("lessons");
  expect(sql).not.toContain(FIXTURE_TABLES.course);
  expect(sql.match(/"lessons_\w+"|"lessons"/g)).toEqual(
    expect.arrayContaining([
      '"lessons"',
      '"lessons_catalogue_has_no_list"',
      '"lessons_keep_side"',
    ]),
  );
});
