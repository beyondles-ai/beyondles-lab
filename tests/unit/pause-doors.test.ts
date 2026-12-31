import path from "node:path";
import { createElement } from "react";
import { z } from "zod";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { memorySourceFiles } from "@/lib/doors/readers/source-files";
import { nodeSourceFiles } from "@/lib/doors/readers/node-fs";
import type { FunctionEntry } from "@/lib/doors/manifest";
import { FUNCTIONS, SCREEN_HELPERS } from "@/server/functions.manifest";
import {
  PAUSE_NO_OWN_GUARD,
  PAUSE_OPEN_DOORS,
  PAUSE_SAVES_NOTHING,
} from "@/server/pause-open-doors";

import { pauseProblems, type PauseCheckInput } from "../support/pause-check";
import {
  MESSAGES,
  current,
  inHtml,
  intlServer,
  renderPage,
  type TestLocale,
} from "../support/render-page";

/**
 * The doors while the writes of an organisation are closed (Dev #453, contract
 * 24x.4): every door that writes asks, and the few that stay open stand in one
 * list with a reason. That the guards also work: tests/db/pause.db.test.ts.
 */
const closed = vi.hoisted(() => ({
  ids: new Set<string>(),
  answers: true,
}));
vi.mock("next-intl/server", () => intlServer);
vi.mock("@/lib/access/maintenance", () => ({
  writesClosed: async (id: string) => {
    if (!closed.answers) throw new Error("no database");
    return closed.ids.has(id);
  },
}));

const files = nodeSourceFiles(path.resolve(__dirname, "..", ".."));
const real: PauseCheckInput = {
  files,
  functions: FUNCTIONS,
  screenHelpers: SCREEN_HELPERS,
  open: PAUSE_OPEN_DOORS,
  savesNothing: PAUSE_SAVES_NOTHING,
  noOwnGuard: PAUSE_NO_OWN_GUARD,
};

/** The two checks of the real Lab read every source file: more than the default of 5 s on a runner. */
const WHOLE_TREE_MS = 30_000;

describe("the doors of this Lab", () => {
  it(
    "every door that writes asks whether the writes are open",
    () => {
      expect(pauseProblems(real)).toEqual([]);
    },
    WHOLE_TREE_MS,
  );

  it(
    "each of them is found when its line is missing",
    () => {
      const line =
        /await assertWritesOpen\((actor\.|input\.)?organisationId\);/g;
      const services = [
        "src/server/services/notes.ts",
        "src/server/services/note-sections.ts",
        "src/server/services/platform-reassign.ts",
        "src/server/services/api-keys.ts",
      ];
      const without: PauseCheckInput["files"] = {
        list: (dir) => files.list(dir),
        read: (name) =>
          services.includes(name)
            ? files.read(name).replace(line, "")
            : files.read(name),
      };
      // One question left anywhere on the way satisfies the check, so every one has to be gone.
      for (const name of services)
        expect(without.read(name), name).not.toMatch(
          /\b(assertWritesOpen|writesClosed|pausedCode|jobMayRun|saveIfStill)\(/,
        );
      const found = pauseProblems({ ...real, files: without });
      for (const text of [
        ...[
          "createNote",
          "updateNote",
          "deleteNote",
          "expireNotes",
          "createNoteSection",
          "updateNoteSection",
          "deleteNoteSection",
          "createApiKey",
          "revokeApiKey",
        ].map((fn) => `(pause) ${fn} writes`),
        "the route POST /api/platform/reassign-owner",
      ])
        expect(found).toContainEqual(expect.stringContaining(text));
    },
    WHOLE_TREE_MS,
  );
});

describe("the access routes, whose handlers come from the shared package", () => {
  const ROUTES = "src/server/access/routes.ts";
  const changed = (change: (text: string) => string): string[] => {
    const text = change(files.read(ROUTES));
    expect(text).not.toBe(files.read(ROUTES));
    // Beside the small Lab below: this part of the check looks at one file at a time.
    return lab({ [ROUTES]: text }).filter((one) => one.includes(ROUTES));
  };

  it.each([
    ["all", 'guarded(routes.all, "/api/access")', "routes.all"],
    ["service", "service: guarded(", "service: ((one) => one)("],
    ["offboarding", "offboarding: guarded(", "offboarding: ((one) => one)("],
  ])("the set %s without `guarded` is found", (set, whole, bare) => {
    expect(changed((text) => text.replace(whole, bare))).toEqual([
      expect.stringContaining(`routes.${set} `),
    ]);
  });

  it.each([
    ["caller", "callerMayWrite(requireSessionCaller)", "requireSessionCaller"],
    [
      "emergency",
      "callerMayWrite(requireEmergencyCaller)",
      "requireEmergencyCaller",
    ],
    ["service", "serviceMayWrite(accessService)", "accessService"],
    ["platform", "platformMayWrite(accessPlatform())", "accessPlatform()"],
    [
      "transaction",
      "transaction: routeTransaction(",
      "transaction: ((one) => one)(",
    ],
    [
      "onChanged",
      "onChanged: outsideRequest(accessChanged)",
      "onChanged: accessChanged",
    ],
  ])("what does not ask is found: %s", (name, whole, bare) => {
    expect(changed((text) => text.replace(whole, bare))).toEqual([
      expect.stringContaining(`"${name}"`),
    ]);
  });

  it("a `guarded` of the Lab's own, and handlers handed on some other way, are found", () => {
    expect(
      changed((text) =>
        text
          .replace("  guarded,\n", "")
          .replace(
            "const routes =",
            "const guarded = (one) => one;\nconst routes =",
          ),
      ),
    ).toHaveLength(3);
    expect(
      changed((text) => `${text}\nexport const everything = routes;\n`),
    ).toHaveLength(1);
    expect(
      changed((text) =>
        text.replace(
          "const routes = createAccessRoutes(",
          "const { all } = createAccessRoutes(",
        ),
      ),
    ).toContainEqual(expect.stringContaining("cannot follow"));
  });
});

/* -------------------------------------------------------------- a made up Lab */

type Entry = FunctionEntry<string, unknown, string>;
const booking = (over: Partial<Entry> = {}): Entry => ({
  service: "bookings",
  scopes: ["write"],
  access: { kind: "create", type: "booking" },
  screen: { action: "bookAction" },
  rest: {
    method: "POST",
    path: "/api/v1/bookings",
    summary: "Book",
    response: z.unknown(),
  },
  mcp: { excluded: "People book for themselves." },
  ...over,
});
const GUARD = 'import { assertWritesOpen } from "@/lib/access/maintenance";\n';
const SERVICE = "src/server/services/bookings.ts";
const ACTIONS = "src/server/actions/bookings.ts";
const LAB: Record<string, string> = {
  "src/lib/access/maintenance.ts":
    "export async function writesClosed() {}\nexport async function assertWritesOpen() {}\nexport async function openWrites() {}",
  "src/lib/access/action-guard.ts":
    'import { writesClosed } from "@/lib/access/maintenance";\nexport async function pausedCode(id) { return (await writesClosed(id)) ? "maintenance" : null; }',
  "src/lib/db.ts": "export const db = {};",
  [SERVICE]: `${GUARD}export async function book(who) { await assertWritesOpen(who); }`,
  [ACTIONS]:
    '"use server";\nimport { book } from "@/server/services/bookings";\nexport async function bookAction(form) { await book(form); }',
  "src/app/api/v1/bookings/route.ts":
    'import { book } from "@/server/services/bookings";\nexport async function POST(request) { return book(request); }',
};
const UNGUARDED = {
  [SERVICE]:
    'import { db } from "@/lib/db";\nexport async function book(who) { await db.booking.create(who); }',
};
const line = {
  why: "outsider-says-no",
  reason: "A guest ends the mails he gets.",
  replay: "The rows of opt_outs since the backup.",
};
const lab = (
  over: Record<string, string> = {},
  input: Partial<PauseCheckInput> = {},
): string[] =>
  pauseProblems({
    files: memorySourceFiles({ ...LAB, ...over }),
    functions: { book: booking() },
    open: {},
    ...input,
  });

describe("what the check finds", () => {
  it("nothing in a Lab whose service asks", () => {
    expect(lab()).toEqual([]);
  });

  it("a writing function nothing guards, by its name", () => {
    expect(lab(UNGUARDED)).toEqual([
      expect.stringMatching(/^\(pause\) book writes/),
    ]);
  });

  it("a word in a comment or a text is no guard", () => {
    expect(
      lab({
        [SERVICE]: `${GUARD}// assertWritesOpen(who)\nexport async function book(who) { return "assertWritesOpen"; }`,
      }),
    ).toHaveLength(1);
  });

  it("opening the writes is no guard", () => {
    expect(
      lab({
        [SERVICE]:
          'import { openWrites } from "@/lib/access/maintenance";\nexport async function book(who) { await openWrites(who); }',
      }),
    ).toHaveLength(1);
  });

  describe("what asks for its own later work", () => {
    // As in the template: the registry holds the hooks, and after the commit they start the runner that asks.
    const RUNNER = {
      "src/lib/access/registry.ts":
        'import { memoryHooks } from "@/lib/access/hooks";\nexport const accessRegistry = { types: { booking: { hooks: memoryHooks } } };',
      "src/lib/access/hooks.ts":
        'import { brainHooks } from "@/lib/access/brain-marks";\nexport const memoryHooks = brainHooks({});',
      "src/lib/access/brain-marks.ts":
        'export async function followSoon(id) { const { followMarks } = await import("@/lib/access/brain-follow"); await followMarks(id); }\nexport function brainHooks() { return { onPurge: (id) => followSoon(id) }; }',
      "src/lib/access/brain-follow.ts":
        'import { writesClosed } from "@/lib/access/maintenance";\nexport async function followMarks(id) { if (await writesClosed(id)) return; }',
    };
    const usesRegistry =
      'import { accessRegistry } from "@/lib/access/registry";\n';

    it.each([
      [
        "the registry",
        `${usesRegistry}export async function book(who) { await writeAccess(accessRegistry, who); }`,
      ],
      [
        "the hooks",
        'import { memoryHooks } from "@/lib/access/hooks";\nexport async function book(who) { await save(who); await memoryHooks.onPurge(who); }',
      ],
      [
        "the run after the commit",
        'import { followSoon } from "@/lib/access/brain-marks";\nexport async function book(who) { await save(who); await followSoon(who); }',
      ],
    ])("is no guard of a function that uses %s", (_, text) => {
      expect(lab({ ...RUNNER, [SERVICE]: text })).toEqual([
        expect.stringMatching(/^\(pause\) book writes/),
      ]);
    });

    it("does not hide the guard of a function that asks itself", () => {
      expect(
        lab({
          ...RUNNER,
          [SERVICE]: `${GUARD}${usesRegistry}export async function book(who) { await assertWritesOpen(who); await writeAccess(accessRegistry, who); }`,
        }),
      ).toEqual([]);
    });

    it("is the guard of a door that only starts the runner", () => {
      expect(
        lab({
          ...RUNNER,
          "src/app/api/worker/follow/route.ts":
            'import { followMarks } from "@/lib/access/brain-follow";\nexport async function POST(request) { return followMarks(request); }',
        }),
      ).toEqual([]);
    });
  });

  it("the guard may stand in every door instead of the service, and then in every one", () => {
    const action =
      '"use server";\nimport { pausedCode } from "@/lib/access/action-guard";\nimport { book } from "@/server/services/bookings";\nexport async function bookAction(form) { if (await pausedCode(form)) return; await book(form); }';
    const route =
      'import { pausedCode } from "@/lib/access/action-guard";\nimport { book } from "@/server/services/bookings";\nexport async function POST(request) { if (await pausedCode(request)) return; return book(request); }';
    const both = {
      ...UNGUARDED,
      [ACTIONS]: action,
      "src/app/api/v1/bookings/route.ts": route,
    };
    expect(lab(both)).toEqual([]);
    expect(lab({ ...UNGUARDED, [ACTIONS]: action })).toEqual([
      expect.stringMatching(/^\(pause\) book writes/),
    ]);
    // A page can call the service by itself, so guarded doors say nothing about it.
    expect(
      lab(both, {
        functions: { book: booking({ screen: { page: "/book" } }) },
      }),
    ).toContainEqual(expect.stringMatching(/^\(pause\) book writes/));
    // The same for a tool that has no route behind it.
    expect(
      lab(both, {
        functions: {
          book: booking({
            rest: { excluded: "Agents only, no program." },
            mcp: { tool: "lab_book" },
          }),
        },
      }),
    ).toContainEqual(expect.stringMatching(/^\(pause\) book writes/));
  });

  it.each([
    ["a function", "export async function sneakAction() {}"],
    ["a constant", "export const sneakAction = async () => {};"],
    ["a renamed export", "async function a() {}\nexport { a as sneakAction };"],
  ])("a new action without a guard, written as %s", (_, text) => {
    expect(
      lab({ "src/app/book/actions.ts": `"use server";\n${text}` }),
    ).toEqual([expect.stringContaining("src/app/book/actions.ts#sneakAction")]);
  });

  it("an action inside a page, which nobody could check", () => {
    expect(
      lab({
        "src/app/book/page.tsx":
          'export default function Page() { async function send() { "use server"; } return send; }',
      }),
    ).toEqual([expect.stringContaining("src/app/book/page.tsx")]);
  });

  it("a screen helper of the manifest needs none", () => {
    const helper = {
      "src/server/actions/keys.ts":
        '"use server";\nexport async function dismissAction() {}',
    };
    expect(lab(helper)).toHaveLength(1);
    expect(
      lab(helper, {
        screenHelpers: { dismissAction: "Removes a cookie, no data changes." },
      }),
    ).toEqual([]);
  });

  it.each([
    ["a function", "export async function POST() {}"],
    ["a table", "const all = { POST: 1 };\nexport const { POST } = all;"],
  ])("a public route without a guard, written as %s", (_, text) => {
    const chat = { "src/app/api/public/chat/route.ts": text };
    expect(lab(chat)).toEqual([
      expect.stringContaining("POST /api/public/chat"),
    ]);
  });

  it("a guard behind a table of handlers counts, and reading needs none", () => {
    expect(
      lab({
        "src/app/api/public/chat/route.ts": `${GUARD}const all = { POST: async (r) => assertWritesOpen(r) };\nexport const { POST } = all;`,
        "src/app/api/public/faq/route.ts": "export async function GET() {}",
      }),
    ).toEqual([]);
  });

  it("a route file it cannot read, and routes of the old router", () => {
    expect(
      lab({
        "src/app/api/odd/route.ts": "module.exports = {};",
        "src/pages/api/upload.ts": "export default function handler() {}",
      }),
    ).toEqual([
      expect.stringContaining("/api/odd"),
      expect.stringContaining("src/pages/api"),
    ]);
  });
});

describe("the list of open doors", () => {
  const unsubscribe = {
    "src/app/api/public/unsubscribe/route.ts":
      'import { db } from "@/lib/db";\nexport async function POST(request) { await db.optOut.create(request); }',
  };
  const door = "POST /api/public/unsubscribe";

  it("lets an outsider say no", () => {
    expect(lab(unsubscribe)).toHaveLength(1);
    expect(lab(unsubscribe, { open: { [door]: line } })).toEqual([]);
  });

  it("takes in what cannot be sent again", () => {
    expect(
      lab(UNGUARDED, {
        open: { book: { ...line, why: "cannot-be-repeated" } },
      }),
    ).toEqual([]);
  });

  it.each(["later", "important customer", "", "constructor"])(
    "knows two reasons and not %j",
    (why) => {
      expect(lab(unsubscribe, { open: { [door]: { ...line, why } } })).toEqual([
        expect.stringContaining(`${door} has the reason`),
      ]);
    },
  );

  it.each(["reason", "replay"])("wants a sentence as %s", (field) => {
    expect(
      lab(unsubscribe, { open: { [door]: { ...line, [field]: "later    " } } }),
    ).toEqual([expect.stringContaining(`"${field}"`)]);
  });

  it("names a door that is there, and one that needs it", () => {
    expect(
      lab(unsubscribe, { open: { [door]: line, "POST /api/gone": line } }),
    ).toEqual([expect.stringContaining("POST /api/gone names no door")]);
    expect(lab({}, { open: { book: line } })).toEqual([
      expect.stringContaining("book has a guard"),
    ]);
    expect(lab({}, { open: { toString: line } })).toEqual([
      expect.stringContaining("toString names no door"),
    ]);
  });

  it.each([
    [
      "needs the owner",
      {
        access: { kind: "thing", type: "booking", level: "own", idParam: "id" },
      },
    ],
    ["is for a person at the screen", { humanOnly: true }],
  ] as [string, Partial<Entry>][])(
    "never holds a function that %s, also not by its route or action",
    (_, over) => {
      const functions = { book: booking(over) };
      expect(
        lab(UNGUARDED, { functions, open: { book: line } }),
      ).toContainEqual(
        expect.stringMatching(/^\(pause\) open door book .*never/),
      );
      for (const key of ["POST /api/v1/bookings", `${ACTIONS}#bookAction`])
        expect(
          lab(UNGUARDED, { functions, open: { [key]: line } }),
        ).toContainEqual(
          expect.stringContaining(`${key} belongs to the function book`),
        );
    },
  );
});

describe("the other two lists", () => {
  const paid = (over: Partial<Entry> = {}) => ({
    book: booking({
      access: { kind: "thing", type: "booking", level: "use", idParam: "id" },
      effects: ["cost"],
      ...over,
    }),
  });
  const savesNothing = { book: "Shows a summary and stores it nowhere." };

  it("a function that only costs something and saves nothing goes on", () => {
    expect(lab(UNGUARDED, { functions: paid() })).toHaveLength(1);
    expect(lab(UNGUARDED, { functions: paid(), savesNothing })).toEqual([]);
  });

  it.each([
    [
      "changes the thing",
      {
        access: {
          kind: "thing",
          type: "booking",
          level: "change",
          idParam: "id",
        },
      },
    ],
    ["creates one", { access: { kind: "create", type: "booking" } }],
    ["acts outside", { effects: ["cost", "outward"] }],
    ["is for a person at the screen", { humanOnly: true }],
    [
      "is a PATCH",
      {
        rest: {
          method: "PATCH",
          path: "/api/v1/bookings",
          summary: "x",
          response: z.unknown(),
        },
      },
    ],
  ] as [string, Partial<Entry>][])("but never one that %s", (_, over) => {
    expect(
      lab(UNGUARDED, { functions: paid(over), savesNothing }),
    ).toContainEqual(expect.stringContaining("book cannot save nothing"));
  });

  it("no line without need, name or reason", () => {
    expect(lab({}, { functions: paid(), savesNothing })).toEqual([
      expect.stringContaining('"book" is not needed'),
    ]);
    expect(
      lab(UNGUARDED, { functions: paid(), savesNothing: { book: "short" } }),
    ).toEqual([expect.stringContaining('"book"')]);
    expect(
      lab({}, { noOwnGuard: { "POST /api/gone": "Nobody outside calls it." } }),
    ).toEqual([expect.stringContaining('"POST /api/gone" is not needed')]);
  });

  it("a handler of a function is never let through as one of nobody", () => {
    expect(
      lab(UNGUARDED, {
        noOwnGuard: { "POST /api/v1/bookings": "Nobody outside calls it." },
      }),
    ).toEqual([
      expect.stringMatching(/^\(pause\) book writes/),
      expect.stringContaining("is not needed"),
    ]);
  });
});

/* ----------------------------------------------------- the answer for outsiders */

describe("pausedCode", () => {
  beforeEach(() => {
    closed.ids = new Set(["org-1"]);
    closed.answers = true;
  });

  it("is the code of the one error mapping for a closed organisation, and null for another", async () => {
    const { pausedCode } = await import("@/lib/access/action-guard");
    expect(await pausedCode("org-1")).toBe("maintenance");
    expect(await pausedCode("org-2")).toBeNull();
  });

  it("does not take a silent database for open", async () => {
    const { pausedCode } = await import("@/lib/access/action-guard");
    closed.answers = false;
    await expect(pausedCode("org-2")).rejects.toThrow("no database");
  });
});

describe.each(["en", "de"] as TestLocale[])(
  "what an outsider gets while the writes are closed (%s)",
  (locale) => {
    const words = MESSAGES[locale].paused;
    const asked = (accept?: string) =>
      new Request(
        "https://lab.example/api/public/chat/Secret%20plan?org=org-1",
        {
          method: "POST",
          headers: accept === undefined ? {} : { accept },
          body: "from anna@example.com",
        },
      );
    const answer = async (accept?: string) => {
      const { pausedResponse } = await import("@/lib/access/paused-response");
      return pausedResponse(asked(accept));
    };
    beforeEach(() => {
      current.locale = locale;
    });

    it.each([
      undefined,
      "*/*",
      "application/json",
      "application/json, text/html;q=0.5",
    ])("a program (%s): JSON", async (accept) => {
      const response = await answer(accept);
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("120");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({
        success: false,
        error: { code: "MAINTENANCE", message: words.body },
      });
    });

    it("a browser: a small page in its language", async () => {
      const response = await answer(
        "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      );
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("120");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("content-type")).toMatch(/^text\/html/);
      const html = await response.text();
      expect(html).toContain(`<html lang="${locale}">`);
      expect(html).toContain(`<h1>${words.title}</h1>`);
      expect(html).toContain(words.body);
      expect(html).not.toMatch(/secret|org-1|anna|chat/i);
    });

    it("the page of a visitor says the same, and nothing else", async () => {
      const { PausedPage } = await import("@/components/access/paused-page");
      expect(PausedPage).toHaveLength(0);
      const html = await renderPage(createElement(PausedPage));
      expect(html).toContain(inHtml(words.title));
      expect(html).toContain(inHtml(words.body));
      expect(html).not.toContain("<form");
    });
  },
);
