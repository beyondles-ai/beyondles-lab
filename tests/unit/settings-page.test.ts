import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  MESSAGES,
  current,
  inHtml,
  intlServer,
  renderPage,
  type TestLocale,
} from "../support/render-page";

/** The settings page after a key could not be changed because the writes are closed (Dev #453). */

vi.mock("next-intl/server", () => intlServer);
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT ${url}`);
  },
}));
vi.mock("@/lib/rbac", () => ({
  requireAccess: async () => ({ organisationId: "org-1", isAdmin: true }),
}));
vi.mock("@/server/services/api-keys", () => ({ listApiKeys: async () => [] }));
vi.mock("@/server/actions/api-keys", () => ({
  createApiKeyAction: async () => undefined,
  dismissNewKeyAction: async () => undefined,
  revokeApiKeyAction: async () => undefined,
}));

const { default: SettingsPage } = await import("@/app/(app)/settings/page");

beforeEach(() => {
  current.locale = "en";
});

describe("the settings page", () => {
  it.each(["en", "de"] as TestLocale[])(
    "says in %s that nothing was saved while the writes are closed",
    async (locale) => {
      current.locale = locale;
      const html = await renderPage(
        SettingsPage({
          searchParams: Promise.resolve({ error: "maintenance" }),
        }),
      );
      expect(html).toContain('role="alert"');
      expect(html).toContain(inHtml(MESSAGES[locale].paused.body));
    },
  );

  it.each([undefined, "invalid", "<b>x</b>"])(
    "says nothing of it for %j, and never repeats the address",
    async (error) => {
      const html = await renderPage(
        SettingsPage({ searchParams: Promise.resolve({ error }) }),
      );
      expect(html).not.toContain(inHtml(MESSAGES.en.paused.body));
      expect(html).not.toContain("<b>x</b>");
    },
  );
});
