import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import de from "../../messages/de.json";
import en from "../../messages/en.json";

// The test runner compiles JSX in classic mode; the components need React in scope.
(globalThis as { React?: typeof React }).React = React;

type Locale = "de" | "en";
const state: { locale: Locale; org: Record<string, unknown> } = { locale: "en", org: {} };
const MESSAGES = { de, en } as const;

vi.mock("next-intl/server", () => ({
  getTranslations: async (namespace: string) => {
    const table = (MESSAGES[state.locale] as unknown as Record<string, Record<string, string>>)[namespace];
    return (key: string) => {
      if (!(key in table)) throw new Error(`missing message ${namespace}.${key}`);
      return table[key];
    };
  },
}));
vi.mock("@/lib/rbac", () => ({ requireOrg: async () => state.org }));
vi.mock("@/lib/frame", () => ({
  LAB_PRODUCT: { kind: "lab", name: "ExampleLab", homeHref: "/" },
  frameContext: async () => ({
    locale: state.locale,
    links: { suite: "https://suite.example/", switchAccount: "https://suite.example/switch" },
    sessionHint: null,
    sessionHintCookie: "hint",
  }),
}));
vi.mock("@/lib/auth", () => ({ organisationDisplayName: () => "Acme Org" }));
vi.mock("@/lib/platform/access", () => ({ hasProductAccess: () => false }));
vi.mock("@/lib/suite-url", () => ({ SUPPORT_MAILTO: "mailto:support@example.com" }));

const session = { email: "person@example.com", name: "Person" };

async function render(): Promise<string> {
  const { default: NoAccessPage } = await import("@/app/kein-zugriff/page");
  return renderToStaticMarkup(await NoAccessPage());
}

describe("no-access page reasons", () => {
  beforeEach(() => {
    state.locale = "en";
  });

  for (const locale of ["en", "de"] as const) {
    const t = MESSAGES[locale].noAccess as Record<string, string>;

    it(`gives a blocked organisation its own text, not the admin advice (${locale})`, async () => {
      state.locale = locale;
      state.org = {
        session,
        access: null,
        gate: { allowed: false, reason: "blocked", lab: null },
        denied: "blocked",
        doorState: "ok",
      };
      const html = await render();
      expect(t.titleBlocked).toBeTruthy();
      expect(t.bodyBlocked).toBeTruthy();
      expect(html).toContain(escape(t.titleBlocked));
      expect(html).toContain(escape(t.bodyBlocked));
      expect(html).toContain("person@example.com");
    });

    it(`keeps the default admin advice for a person without the Lab (${locale})`, async () => {
      state.locale = locale;
      state.org = {
        session,
        access: null,
        gate: { allowed: true, reason: "enabled", lab: null },
        denied: "no-product-access",
        doorState: "ok",
      };
      const html = await render();
      expect(html).not.toContain(escape(t.titleBlocked));
      expect(html).not.toContain(escape(t.bodyBlocked));
    });

    it(`keeps the operator error state for an unavailable door (${locale})`, async () => {
      state.locale = locale;
      state.org = {
        session,
        access: null,
        gate: { allowed: true, reason: "enabled", lab: null },
        denied: "unavailable",
        doorState: "unconfigured",
      };
      const html = await render();
      expect(html).toContain(escape(t.titleNotConfigured));
      expect(html).not.toContain(escape(t.bodyBlocked));
    });
  }
});

function escape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
}
