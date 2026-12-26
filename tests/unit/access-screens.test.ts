import { readFileSync, readdirSync } from "node:fs";
import { createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AccessType } from "@/lib/access/registry";
import type { ThingType } from "@/lib/platform-client/core/access-list";

import {
  MESSAGES,
  current,
  inHtml,
  renderPage,
  type TestLocale,
} from "../support/render-page";
import { settled } from "../support/settled";

/**
 * `src/components/access`: the share button, the owner names, the locked page
 * and the trash, for every Lab alike (Dev #453, contract 13.5, 14 and 15). What
 * the pages of the example show with them: tests/unit/notes-pages.test.ts.
 */
vi.mock("react", async (original) =>
  (await import("../support/settled")).keepingState(
    await original<typeof import("react")>(),
  ),
);
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => undefined }),
}));

/** What the pieces of the shared package were given. */
const given: Record<"button" | "trash", Record<string, unknown> | null> = {
  button: null,
  trash: null,
};
vi.mock("@/components/share/access", async (original) => {
  const share = await original<typeof import("@/components/share/access")>();
  return {
    ...share,
    AccessButton: (props: Parameters<typeof share.AccessButton>[0]) => {
      given.button = { ...props };
      return null;
    },
    TrashView: (props: Parameters<typeof share.TrashView>[0]) => {
      given.trash = { ...props };
      return share.TrashView(props);
    },
  };
});

const FOLDER = "src/components/access";
const files = readdirSync(FOLDER);
const source = (file: string): string =>
  readFileSync(`${FOLDER}/${file}`, "utf8");

const calls: { url: string; body: unknown }[] = [];
let answer: (url: string) => unknown = () => ({});
beforeEach(() => {
  current.locale = "en";
  calls.length = 0;
  given.button = given.trash = null;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    calls.push({
      url,
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    return Response.json({ success: true, data: answer(url) });
  });
});

describe("the folder every Lab takes byte for byte", () => {
  it("holds all the pieces", () => {
    expect(files).toEqual(
      expect.arrayContaining([
        "access-client.tsx",
        "access-endpoint.ts",
        "access-server.ts",
        "error-key.ts",
        "trash-list.tsx",
        "trash-types.ts",
      ]),
    );
  });

  it("names nothing of the example, not even in a comment", () => {
    expect(files.filter((file) => /note/i.test(file + source(file)))).toEqual(
      [],
    );
  });

  it("keeps the registry and everything of the server out of the browser", () => {
    const server = files.filter((file) =>
      /^import "server-only";$/m.test(source(file)),
    );
    expect(server).toEqual(
      expect.arrayContaining(["access-server.ts", "trash-types.ts"]),
    );
    const forBrowser = files.filter((file) => !server.includes(file));
    const leaking = forBrowser.filter((file) =>
      /^import (?!type )[^;]*from "@\/(lib\/access\/|server\/|components\/access\/(access-server|trash-types))/m.test(
        source(file),
      ),
    );
    expect(leaking).toEqual([]);
  });
});

describe("the words for a refusal", () => {
  it("passes on what it knows, and a code the Lab has words for", async () => {
    const { errorKeyOf } = await import("@/components/access/error-key");
    expect(errorKeyOf("maintenance")).toBe("maintenance");
    expect(errorKeyOf("report_running")).toBe("internal_error");
    const own = new Set(["report_running"]);
    expect(errorKeyOf("report_running", own)).toBe("report_running");
    expect(errorKeyOf("maintenance", own)).toBe("maintenance");
  });

  it.each([
    "db_password_wrong",
    "<script>",
    "",
    "constructor",
    "__proto__",
    "Forbidden",
  ])("never passes on the unknown code %j", async (code) => {
    const { errorKeyOf } = await import("@/components/access/error-key");
    expect(errorKeyOf(code)).toBe("internal_error");
    expect(errorKeyOf(code, new Set(["report_running"]))).toBe(
      "internal_error",
    );
  });
});

describe("whose things these are", () => {
  const list = async (things: { type: AccessType; id: string }[]) => {
    const { ThingOwner, ThingOwners } =
      await import("@/components/access/access-client");
    return settled(() =>
      renderPage(
        createElement(
          ThingOwners,
          { things } as Parameters<typeof ThingOwners>[0],
          ...things.map((thing) =>
            createElement(
              "p",
              { key: `${thing.type}/${thing.id}` },
              `[${thing.type}]`,
              createElement(ThingOwner, thing),
            ),
          ),
        ),
      ),
    );
  };

  it("asks once for a list of two types and gives each thing its own owner", async () => {
    answer = () => ({
      owners: {
        "note/1": { name: "Anna Berg", mine: false },
        "note_section/1": { name: "Ben Otto", mine: false },
      },
    });
    const things = [
      { type: "note", id: "1" },
      { type: "note_section", id: "1" },
    ] as const;
    const { first, html } = await list([...things]);
    expect(calls).toEqual([
      { url: "/api/access/labels", body: { refs: things } },
    ]);
    // Until the names are there nothing is guessed.
    expect(first).not.toContain("Berg");
    const [, one, two] = html.split(/\[note(?:_section)?\]/);
    expect(one).toContain("Anna Berg");
    expect(one).not.toContain("Ben Otto");
    expect(two).toContain("Ben Otto");
    expect(two).not.toContain("Anna Berg");
  });

  it("says nothing about a thing the server left out, not even that it was asked for", async () => {
    answer = () => ({
      owners: { "note/1": { name: "Anna Berg", mine: false } },
    });
    const { html } = await list([{ type: "note_section", id: "1" }]);
    expect(html).toContain("<p>[note_section]</p>");
    expect(html).not.toContain("Anna Berg");
  });
});

describe("the button Access", () => {
  it("shows a block and sentences of the Lab only when it is given some", async () => {
    const { ThingAccessButton } =
      await import("@/components/access/access-client");
    const thing = { type: "note", id: "1" } as const;
    const props = { ...thing, linkUrl: "https://lab.example/x" };
    await renderPage(createElement(ThingAccessButton, props));
    expect(given.button).toMatchObject({ thing, linkUrl: props.linkUrl });
    expect(given.button?.slots).toBeUndefined();
    expect(given.button?.refusals).toBeUndefined();

    const own = {
      slots: { beforeMore: "Guests read this." },
      refusals: { UNDER_REVIEW: "Ask the review team first." },
    };
    await renderPage(createElement(ThingAccessButton, { ...props, ...own }));
    expect(given.button).toMatchObject({ thing, ...own });
  });
});

/** Another registry behind the same screens. */
async function withTypes(
  types: Record<string, ThingType>,
): Promise<typeof import("@/components/access/trash-types")> {
  const { defineAccessRegistry } =
    await import("@/lib/platform-client/core/access-list");
  vi.resetModules();
  vi.doMock("@/lib/access/registry", () => ({
    accessRegistry: defineAccessRegistry({ productKey: "testlab", types }),
  }));
  try {
    return await import("@/components/access/trash-types");
  } finally {
    vi.doUnmock("@/lib/access/registry");
    vi.resetModules();
  }
}
const type = (table: string, over: Partial<ThingType> = {}): ThingType => ({
  table,
  columns: "camel",
  titleColumn: null,
  usable: false,
  link: (id) => `/${table}/${id}`,
  labels: { en: table, de: table },
  retention: "deletable",
  ...over,
});

describe("the types of the trash", () => {
  it("are those of the registry, in its order", async () => {
    const { hasTrash, trashTypes } =
      await import("@/components/access/trash-types");
    expect(trashTypes()).toEqual(["note", "note_section"]);
    expect(hasTrash()).toBe(true);
  });

  it("leave out a type that never lies there", async () => {
    const { hasTrash, trashTypes } = await withTypes({
      report: type("reports", { trashable: true }),
      host: type("hosts", { trashable: false }),
      agenda: type("agendas"),
    });
    expect(trashTypes()).toEqual(["report", "agenda"]);
    expect(hasTrash()).toBe(true);
  });

  it("are none when nothing can lie there", async () => {
    const { hasTrash, trashTypes } = await withTypes({
      host: type("hosts", { trashable: false }),
    });
    expect(trashTypes()).toEqual([]);
    expect(hasTrash()).toBe(false);
  });
});

describe.each(["en", "de"] as TestLocale[])("the trash (%s)", (locale) => {
  const words = MESSAGES[locale].share.access.trash;
  const show = async (props: {
    types: AccessType[];
    refusals?: Record<string, string>;
  }) => {
    const { TrashList } = await import("@/components/access/trash-list");
    return settled(() => renderPage(createElement(TrashList, props)));
  };
  beforeEach(() => {
    current.locale = locale;
  });

  it("asks for exactly the types it is given, and shows what lies there", async () => {
    answer = (url) => ({
      items: url.endsWith("type=note")
        ? [
            {
              ref: { type: "note", id: "1" },
              title: "Old plan",
              ownerName: null,
              deletedByName: null,
              deletedAt: "2026-12-01T10:00:00Z",
              purgeAfter: null,
              canRestore: true,
              canPurge: false,
              waitsForOwner: false,
            },
          ]
        : [],
      nextCursor: null,
    });
    const refusals = { SLUG_TAKEN: "This address is taken." };
    const { first, html } = await show({
      types: ["note", "note_section"],
      refusals,
    });
    expect(first).toContain('aria-busy="true"');
    expect(calls.map(({ url }) => url)).toEqual([
      "/api/access/trash?type=note",
      "/api/access/trash?type=note_section",
    ]);
    expect(html).toContain("Old plan");
    expect(html).not.toContain(inHtml(words.empty));
    expect(given.trash?.refusals).toEqual(refusals);
  });

  it("shows its empty state without a question when the Lab has no such type", async () => {
    const { html } = await show({ types: [] });
    expect(calls).toEqual([]);
    expect(html).toContain('aria-busy="false"');
    expect(html).toContain(inHtml(words.empty));
  });
});
