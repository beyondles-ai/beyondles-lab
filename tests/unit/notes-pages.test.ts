import { createHmac } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  MESSAGES,
  current,
  inHtml,
  intlServer,
  renderPage,
  type TestLocale,
} from "../support/render-page";

/**
 * The screens of the example: list, note, sections, section page and trash
 * (Dev #453, contract 13.5, 15 and 22.1). The rule itself is tested in the
 * shared package and against the database; here it is what each answer of the
 * rule shows, and above all what it does not show.
 */

const caller = {
  organisationId: "org-1",
  principals: ["user:me"],
  callerKind: "human",
  humanPresent: true,
  personUserId: "me",
};
const ctx = {
  access: { userId: "me", organisationId: "org-1" },
  caller: { ...caller },
  organisationId: "org-1",
  token: "t",
  isAdmin: false,
};
const opened = new Map<
  string,
  { thing: Record<string, unknown>; parent: null; level: string }
>();
const notes = vi.fn();
const badges = vi.fn();
const sections = vi.fn();
const section = vi.fn();
const incoming = new Headers({
  cookie: "platform-auth-token=abc",
  authorization: "Bearer other",
});

vi.mock("next-intl/server", () => intlServer);
vi.mock("next/headers", () => ({ headers: async () => incoming }));
vi.mock("next/link", async () => {
  const { createElement } = await import("react");
  return {
    default: ({ href, children, ...rest }: { href: string; children: never }) =>
      createElement("a", { href, ...rest }, children),
  };
});
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => undefined }),
  unstable_rethrow: () => undefined,
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  redirect: (to: string) => {
    throw new Error(`NEXT_REDIRECT ${to}`);
  },
}));
vi.mock("@/lib/rbac", () => ({ requireAccess: async () => ctx }));
vi.mock("@/lib/actor", () => ({ uiActor: () => ({ door: "ui" }) }));
vi.mock("@/lib/access/executor", () => ({
  withAccessTx: (work: (sql: object) => unknown) => work({}),
}));
vi.mock("@/lib/access/load", () => ({
  openThing: async (_sql: object, _caller: object, type: string, id: string) =>
    opened.get(`${type}/${id}`) ?? null,
}));
vi.mock("@/lib/access/labels", () => ({
  noteBadges: (...args: unknown[]) => badges(...args),
}));
vi.mock("@/lib/access/platform", async () => {
  const { accessLinks } =
    await import("@/lib/platform-client/core/access-list");
  return {
    accessLinkProofs: () =>
      accessLinks({
        secret: "s".repeat(40),
        hmac: (key, text) =>
          createHmac("sha256", key).update(text, "utf8").digest(),
      }),
  };
});
vi.mock("@/server/services/notes", () => ({
  listNotes: () => notes(),
  getNote: async (_actor: object, id: string) => ({
    id,
    title: "Budget 2027",
    body: "Numbers",
    ownerUserId: "anna",
  }),
}));
vi.mock("@/server/services/note-sections", () => ({
  listNoteSections: () => sections(),
  getNoteSection: () => section(),
}));
vi.mock("@/server/actions/notes", () => ({
  createNoteAction: async () => undefined,
  updateNoteAction: async () => undefined,
  deleteNoteAction: async () => undefined,
  summariseNoteAction: async () => null,
}));
vi.mock("@/server/actions/note-sections", () => ({
  createNoteSectionAction: async () => undefined,
  updateNoteSectionAction: async () => undefined,
  deleteNoteSectionAction: async () => undefined,
}));

const NOTE = "11111111-1111-4111-8111-111111111111";
const SECTION = "22222222-2222-4222-8222-222222222222";
const when = new Date("2026-12-01T10:00:00Z");

const open = (
  type: string,
  id: string,
  level: string,
  parentId: string | null = null,
): void => {
  opened.set(`${type}/${id}`, {
    thing: { type, id, organisationId: "org-1", parentId },
    parent: null,
    level,
  });
};
const sectionView = (over: object = {}) => ({
  id: SECTION,
  noteId: NOTE,
  title: "Travel",
  body: "Trains only",
  access: { level: "see", own: false },
  createdAt: when,
  updatedAt: when,
  ...over,
});
const proofOf = async (type: string, id: string): Promise<string> =>
  (await import("@/lib/access/platform"))
    .accessLinkProofs()
    .proof({ type, id, organisationId: "org-1" }) as string;

type Search = Record<string, string | string[]>;
const listPage = async (search: { error?: string } = {}) =>
  renderPage(
    (await import("@/app/(app)/notes/page")).default({
      searchParams: Promise.resolve(search),
    }),
  );
const notePage = async (search: Search = {}) =>
  renderPage(
    (await import("@/app/(app)/notes/[noteId]/page")).default({
      params: Promise.resolve({ noteId: NOTE }),
      searchParams: Promise.resolve(search as never),
    }),
  );
const sectionPage = async (search: Search = {}) =>
  renderPage(
    (await import("@/app/(app)/notes/sections/[sectionId]/page")).default({
      params: Promise.resolve({ sectionId: SECTION }),
      searchParams: Promise.resolve(search as never),
    }),
  );

const refusal = (status: number, code: string, details?: object) =>
  new Response(JSON.stringify({ success: false, error: { code, details } }), {
    status,
  });
const LOCKED = {
  kind: { type: "note", en: "Note", de: "Notiz" },
  ownerName: "Anna Berg",
  deciders: ["Anna Berg"],
  myRequest: null,
};
const asked = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();

beforeEach(() => {
  current.locale = "en";
  opened.clear();
  ctx.caller = { ...caller };
  for (const fn of [notes, badges, sections, section, asked]) fn.mockReset();
  sections.mockResolvedValue([]);
  vi.stubGlobal("fetch", asked);
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://examplelab.example");
  vi.stubEnv("MCP_SELF_BASE_URL", "http://127.0.0.1:9");
});

describe.each(["en", "de"] as TestLocale[])(
  "the list of notes (%s)",
  (locale) => {
    const words = MESSAGES[locale];
    beforeEach(() => {
      current.locale = locale;
    });

    it("says how to start when there is none, and that a new one is private", async () => {
      notes.mockResolvedValue([]);
      badges.mockResolvedValue(new Map());
      const html = await listPage();
      expect(html).toContain(inHtml(words.notes.emptyTitle));
      expect(html).toContain(inHtml(words.notes.newHint));
      expect(html).not.toContain('name="visibility"');
    });

    it("shows how far each note reaches, on a wide and on a narrow screen", async () => {
      notes.mockResolvedValue([
        {
          id: "a",
          title: "Plan",
          body: "",
          ownerUserId: "me",
          createdAt: when,
        },
      ]);
      badges.mockResolvedValue(new Map([["a", "shared"]]));
      const html = await listPage();
      const [wide, narrow] = html.split("by-app-mobile-only");
      expect(wide).toContain("by-app-desktop-only");
      for (const part of [wide, narrow]) {
        expect(part).toContain("Plan");
        expect(part).toContain(inHtml(words.share.access.badge.shared));
        expect(part).toContain(inHtml(words.notes.ownerYou));
      }
    });
  },
);

describe("a note that went away while the list was built", () => {
  it("is left out and not counted", async () => {
    notes.mockResolvedValue([
      { id: "a", title: "Plan", body: "", ownerUserId: "me", createdAt: when },
      {
        id: "b",
        title: "Secret salaries",
        body: "",
        ownerUserId: "anna",
        createdAt: when,
      },
    ]);
    badges.mockResolvedValue(new Map([["a", "only_you"]]));
    const html = await listPage();
    expect(html).not.toContain("Secret salaries");
    expect(html).toMatch(/by-app-panel-count">1</);
  });
});

describe("the page of a note", () => {
  it.each(["en", "de"] as TestLocale[])(
    "lets nobody spend money who may only read (%s)",
    async (locale) => {
      current.locale = locale;
      const { summary } = MESSAGES[locale].notes;
      open("note", NOTE, "see");
      const reader = await notePage();
      expect(reader).not.toContain(inHtml(summary.button));
      expect(reader).not.toContain(inHtml(summary.hint));
      for (const level of ["use", "change", "owner"]) {
        open("note", NOTE, level);
        const html = await notePage();
        expect(html, level).toContain(inHtml(summary.button));
        expect(html, level).toContain(inHtml(summary.hint));
      }
    },
  );

  it("offers a reader neither change nor trash", async () => {
    open("note", NOTE, "see");
    const html = await notePage();
    expect(html).toContain("Budget 2027");
    expect(html).toContain(inHtml(MESSAGES.en.share.access.button));
    expect(html).not.toContain(inHtml(MESSAGES.en.notes.delete));
    expect(html).not.toContain("<textarea");
    expect(html).toContain(inHtml(MESSAGES.en.notes.sections.emptyRead));
  });

  it.each([
    ["change", "deleteHintColleague"],
    ["owner", "deleteHint"],
  ] as const)(
    "tells somebody with the level %s what the trash does",
    async (level, hint) => {
      open("note", NOTE, level);
      const html = await notePage();
      expect(html).toContain(inHtml(MESSAGES.en.notes[hint]));
      expect(html).toContain(inHtml(MESSAGES.en.notes.sections.create));
    },
  );

  it("shows the sections, and what may be done with each", async () => {
    open("note", NOTE, "see");
    sections.mockResolvedValue([
      sectionView(),
      sectionView({
        id: "s2",
        title: "Hotels",
        access: { level: "change", own: true },
      }),
    ]);
    const html = await notePage();
    const [, travel, hotels] = html.split('id="section-');
    expect(travel).not.toContain(MESSAGES.en.notes.sections.edit);
    expect(hotels).toContain(MESSAGES.en.notes.sections.edit);
    expect(hotels).toContain(MESSAGES.en.share.access.own.badge);
  });

  it.each(["en", "de"] as TestLocale[])(
    "keeps the note readable when the sections cannot be loaded (%s)",
    async (locale) => {
      current.locale = locale;
      open("note", NOTE, "see");
      const log = vi
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
      sections.mockRejectedValue(
        new Error('relation "note_sections" says: Secret salaries'),
      );
      const html = await notePage();
      expect(html).toContain("Numbers");
      expect(html).toContain(
        inHtml(MESSAGES[locale].notes.sections.errorTitle),
      );
      expect(html).not.toContain("Secret salaries");
      expect(JSON.stringify(log.mock.calls)).not.toContain("Secret salaries");
      log.mockRestore();
    },
  );

  it.each([
    "maintenance",
    "ai_not_configured",
    "key_frozen",
    "access_unavailable",
  ] as const)("has words for the refusal %s", async (code) => {
    open("note", NOTE, "owner");
    expect(await notePage({ error: code })).toContain(
      inHtml(MESSAGES.en.notes.errors[code]),
    );
  });

  it("never prints a code it does not know", async () => {
    open("note", NOTE, "owner");
    const html = await notePage({ error: "<script>x" });
    expect(html).toContain(inHtml(MESSAGES.en.notes.errors.internal_error));
    expect(html).not.toContain("script&gt;x");
  });
});

describe.each([
  ["note", NOTE, notePage],
  ["note_section", SECTION, sectionPage],
] as const)("a %s the person does not see", (type, id, page) => {
  it("is not found, without a question that could tell more", async () => {
    await expect(page()).rejects.toThrow("NEXT_NOT_FOUND");
    expect(asked).not.toHaveBeenCalled();
  });

  it("is not found when the way here proves nothing", async () => {
    asked.mockImplementation(async () => refusal(404, "NOT_FOUND"));
    await expect(page({ al: "forged" })).rejects.toThrow("NEXT_NOT_FOUND");
    await expect(page({ via: "note/x" })).rejects.toThrow("NEXT_NOT_FOUND");
    expect(asked).toHaveBeenCalledTimes(2);
  });

  it.each([
    [401, "UNAUTHENTICATED"],
    [403, "FORBIDDEN"],
    [403, "HUMAN_ONLY"],
    [429, "RATE_LIMITED"],
  ])("is not found for every other refusal (%s %s)", async (status, code) => {
    asked.mockResolvedValue(refusal(status, code, LOCKED));
    await expect(page({ al: await proofOf(type, id) })).rejects.toThrow(
      "NEXT_NOT_FOUND",
    );
  });

  it("names whom to ask when a copied link led here, and no title", async () => {
    asked.mockResolvedValue(
      refusal(403, "ACCESS_REQUIRED", { ...LOCKED, title: "Budget 2027" }),
    );
    const al = await proofOf(type, id);
    const html = await page({ al });
    expect(html).toContain("Anna Berg");
    expect(html).not.toContain("Budget 2027");
    const [url, init] = asked.mock.calls[0];
    expect(url).toBe(`http://127.0.0.1:9/api/access/${type}/${id}?al=${al}`);
    expect(init.redirect).toBe("manual");
    expect(init.headers).toEqual({
      accept: "application/json",
      cookie: "platform-auth-token=abc",
    });
  });

  it("says nothing but that it is not available for a type that hides its owner", async () => {
    asked.mockResolvedValue(refusal(403, "NOT_AVAILABLE"));
    const html = await page({ via: "note/x" });
    expect(html).toContain(inHtml(MESSAGES.en.share.access.notAvailable));
  });

  it("asks nothing for a caller who brought another proof next to the cookie", async () => {
    ctx.caller.humanPresent = false;
    await expect(page({ al: await proofOf(type, id) })).rejects.toThrow(
      "NEXT_NOT_FOUND",
    );
    expect(asked).not.toHaveBeenCalled();
  });

  it("shows the error state, not a guess, when the route is down", async () => {
    asked.mockResolvedValue(refusal(503, "ACCESS_UNAVAILABLE"));
    await expect(page({ al: "x" })).rejects.toThrow("503");
  });
});

describe("the page of a section", () => {
  it("leads to the note, at the section, and takes an error along", async () => {
    open("note_section", SECTION, "see", NOTE);
    open("note", NOTE, "see");
    await expect(sectionPage()).rejects.toThrow(
      `NEXT_REDIRECT /notes/${NOTE}#section-${SECTION}`,
    );
    await expect(sectionPage({ error: "conflict" })).rejects.toThrow(
      `NEXT_REDIRECT /notes/${NOTE}?error=conflict#section-${SECTION}`,
    );
  });

  it("stands alone for somebody who does not see the note, and does not mention it", async () => {
    open("note_section", SECTION, "see", NOTE);
    section.mockResolvedValue(
      sectionView({ access: { level: "see", own: true } }),
    );
    const html = await sectionPage();
    expect(html).toContain("Trains only");
    expect(html).not.toContain("Budget 2027");
    expect(html).not.toContain(NOTE);
  });
});

describe("the address behind Copy link", () => {
  it("is the configured one, with a proof for exactly this thing", async () => {
    const { linkToCopyOf } = await import("@/components/access/access-server");
    const link = new URL(
      linkToCopyOf({ type: "note", id: NOTE, organisationId: "org-1" }),
    );
    expect(link.origin + link.pathname).toBe(
      `https://examplelab.example/notes/${NOTE}`,
    );
    expect(link.searchParams.get("al")).toBe(await proofOf("note", NOTE));
    expect(link.searchParams.get("al")).not.toBe(
      await proofOf("note", SECTION),
    );
  });
});

describe.each(["en", "de"] as TestLocale[])("the trash (%s)", (locale) => {
  it("starts with its loading state inside the frame's heading", async () => {
    current.locale = locale;
    const html = await renderPage(
      (await import("@/app/(app)/trash/page")).default(),
    );
    expect(html).toContain(inHtml(MESSAGES[locale].trash.intro));
    expect(html).toContain('aria-busy="true"');
  });
});

describe("the navigation", () => {
  it.each(["en", "de"] as TestLocale[])(
    "has the trash (%s)",
    async (locale) => {
      current.locale = locale;
      const { labNavGroups } = await import("@/lib/lab-nav");
      const items = (await labNavGroups(false)).flatMap((group) => group.items);
      expect(items).toContainEqual(
        expect.objectContaining({
          href: "/trash",
          label: MESSAGES[locale].nav.trash,
        }),
      );
    },
  );
});

describe("the index of the share blocks", () => {
  it("is loaded by no page: it brings hooks along, and then the build of a server page fails", () => {
    const pages = readdirSync("src/app", {
      recursive: true,
      encoding: "utf8",
    }).filter((file) => file.endsWith(".tsx"));
    expect(pages.length).toBeGreaterThan(5);
    const loading = pages.filter((file) => {
      const source = readFileSync(`src/app/${file}`, "utf8");
      return (
        !/^["']use client["']/.test(source) &&
        /from ["']@\/components\/share(\/access)?["']/.test(source)
      );
    });
    expect(loading).toEqual([]);
  });
});
