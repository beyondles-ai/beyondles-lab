import { createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  MESSAGES,
  current,
  inHtml,
  renderPage,
  type TestLocale,
} from "../support/render-page";

import type { SummaryState } from "@/components/notes/summarise-button";

/**
 * What the button shows for each answer of its action. The answer itself comes
 * from React's `useActionState`, which needs a browser, so only that is given.
 */
const answer: { state: SummaryState; pending: boolean } = {
  state: null,
  pending: false,
};
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useActionState: () => [answer.state, () => undefined, answer.pending],
  };
});

const show = async (state: SummaryState, pending = false): Promise<string> => {
  Object.assign(answer, { state, pending });
  const { SummariseButton } =
    await import("@/components/notes/summarise-button");
  return renderPage(
    createElement(SummariseButton, { noteId: "n-1", action: async () => null }),
  );
};

beforeEach(() => {
  current.locale = "en";
});

describe.each(["en", "de"] as TestLocale[])(
  "the summary of a note (%s)",
  (locale) => {
    const { summary, errors } = MESSAGES[locale].notes;
    beforeEach(() => {
      current.locale = locale;
    });

    it("starts with the button and says that AI writes it", async () => {
      const html = await show(null);
      expect(html).toContain(inHtml(summary.button));
      expect(html).toContain(inHtml(summary.hint));
      expect(html).toContain('name="noteId" value="n-1"');
    });

    it("cannot be clicked twice while it works", async () => {
      const html = await show(null, true);
      expect(html).toContain(inHtml(summary.working));
      expect(html).toMatch(/<button[^>]*disabled/);
    });

    it("shows the text as text, never as markup", async () => {
      const html = await show({
        summary: "Trains only <img src=x onerror=alert(1)>",
      });
      expect(html).toContain("Trains only &lt;img");
      expect(html).not.toContain("<img");
      expect(html).toContain(inHtml(summary.again));
    });

    it.each([
      "forbidden",
      "ai_not_configured",
      "ai_unavailable",
      "rate_limited",
    ] as const)("has words for the refusal %s", async (code) => {
      const html = await show({ error: code });
      expect(html).toContain('role="alert"');
      expect(html).toContain(inHtml(errors[code]));
    });

    it("never shows a code it does not know", async () => {
      const html = await show({ error: "db_password_wrong" });
      expect(html).toContain(inHtml(errors.internal_error));
      expect(html).not.toContain("db_password_wrong");
    });
  },
);
