import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import de from "../../messages/de.json";
import en from "../../messages/en.json";
import { LAB_PUBLIC_PATHS } from "@/lib/public-paths";
import { isPublicPath } from "@/lib/public-paths-rules";

/**
 * The page behind `/p/<id>` (Dev #453, contract 5.5 and 22.1): readable
 * without a sign-in while the note is public, and one and the same "not
 * found" for everything else. Which notes are public is decided by
 * `getPublicNote`, which has its own tests against a database.
 */

// The test runner compiles JSX in classic mode; the components need React in scope.
(globalThis as { React?: typeof React }).React = React;

const MESSAGES = { en, de } as const;
const state: { locale: keyof typeof MESSAGES } = { locale: "en" };
const getPublicNote = vi.fn();

vi.mock("@/server/services/note-public", () => ({
  getPublicNote: (id: string) => getPublicNote(id),
}));
vi.mock("next-intl/server", () => ({
  getLocale: async () => state.locale,
  getTranslations: async (namespace: string) => (key: string) => {
    const table = MESSAGES[state.locale][namespace as "publicNote"] as Record<
      string,
      string
    >;
    if (!(key in table)) throw new Error(`missing message ${namespace}.${key}`);
    return table[key];
  },
}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));

const ID = "0b8f6d7e-3f0e-4b8e-9d5c-0c6f3f0a1b2c";
const NOTE = {
  id: ID,
  title: "Opening hours",
  body: "Open <b>daily</b>.",
};

async function render(id = ID): Promise<string> {
  const { default: PublicNotePage } = await import("@/app/p/[id]/page");
  return renderToStaticMarkup(
    await PublicNotePage({ params: Promise.resolve({ id }) }),
  );
}

beforeEach(() => {
  state.locale = "en";
  getPublicNote.mockReset();
});

describe("the public page of a note", () => {
  it.each(["en", "de"] as const)(
    "shows title and text of the note (%s)",
    async (locale) => {
      state.locale = locale;
      getPublicNote.mockResolvedValue(NOTE);
      const html = await render();
      expect(html).toContain("Opening hours");
      expect(html).toContain(MESSAGES[locale].publicNote.kicker);
      expect(html).toContain("Open &lt;b&gt;daily&lt;/b&gt;.");
    },
  );

  it("carries nothing about the owner, about access or about sections, even if the service handed it over by mistake", async () => {
    getPublicNote.mockResolvedValue({
      ...NOTE,
      ownerUserId: "user-anna",
      ownerName: "Anna Owner",
      organisationId: "org-1",
      accessKeys: ["public", "team:t1"],
      visibility: "CUSTOM",
      sections: [
        { id: "s1", title: "Summer", body: "Longer.", ownerName: "Ben Hidden" },
      ],
      hiddenSections: 3,
    });
    const html = await render();
    expect(html).not.toMatch(
      /anna|ben hidden|org-1|team:|accessKeys|CUSTOM|owner|summer|longer|section/i,
    );
    expect(html).not.toContain(ID);
    // Byte for byte the page of a note that has no sections: no count, no gap.
    getPublicNote.mockResolvedValue(NOTE);
    expect(await render()).toBe(html);
  });

  it("is not found for a note that is not public, in the trash, locked or unknown: the service says null to all", async () => {
    getPublicNote.mockResolvedValue(null);
    await expect(render()).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("is not found for an id that is none, without asking the database", async () => {
    for (const id of ["x", "' OR 1=1", "%00"])
      await expect(render(id)).rejects.toThrow("NEXT_NOT_FOUND");
    expect(getPublicNote).not.toHaveBeenCalled();
  });

  it("does not turn a failure into a not found", async () => {
    getPublicNote.mockRejectedValue(new Error("database away"));
    await expect(render()).rejects.toThrow("database away");
  });

  it("is never kept in a cache and never offered to a search engine", async () => {
    const page = await import("@/app/p/[id]/page");
    expect(page.dynamic).toBe("force-dynamic");
    expect(page.metadata.robots).toEqual({ index: false, follow: false });
  });
});

describe("the way to the public page", () => {
  it("needs no sign-in for /p and what lies below it", () => {
    expect(isPublicPath(`/p/${ID}`, LAB_PUBLIC_PATHS)).toBe(true);
  });

  it("opens nothing else of the Lab", () => {
    for (const path of [
      "/",
      "/notes",
      `/notes/${ID}`,
      "/notes/sections/s1",
      "/trash",
      "/pages",
      "/profile",
      "/settings",
      "/api/access/note/x",
    ]) {
      expect(isPublicPath(path, LAB_PUBLIC_PATHS), path).toBe(false);
    }
  });
});
