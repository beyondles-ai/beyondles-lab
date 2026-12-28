import type { ShellLinks } from "@/components/app-shell/types";

/**
 * The ways from this Lab into the Beyondles Suite: "Back to Suite", the
 * person menu (Profile, Organisation settings, Switch account, Sign out) and
 * the no-access page.
 *
 * The base is ALWAYS the Suite of the running environment, read on the server
 * at runtime (`platformUrl()`), never a value baked into the browser bundle
 * and never hard-coded, or a staging user lands in the production Suite and
 * loses the session. Pure functions, so tests can call them without Next.
 */

/** Help and docs in the person menu. */
export const HELP_URL = "https://docs.beyondles.ai";

/** Support address of the error state ("Contact support"). */
export const SUPPORT_MAILTO = "mailto:support@beyondles.ai";

/**
 * The Suite's base URL without a trailing slash, or `null` without one. An
 * empty value is not a set value. There is no default: a missing address gives
 * no link and never the production Suite (contract 24z.24 (e)).
 */
export function suiteBaseUrl(platformUrl: string | null | undefined): string | null {
  const base = (platformUrl ?? "").trim().replace(/\/+$/, "");
  return base || null;
}

/**
 * The Suite's account chooser; it sends the person back to `startUrl` after a
 * switch. `undefined` without a Suite.
 */
export function switchAccountUrl(suite: string, startUrl: string | null): string | undefined {
  const origin = suiteBaseUrl(suite);
  if (!origin) return undefined;
  const base = `${origin}/accounts`;
  return startUrl ? `${base}?callbackUrl=${encodeURIComponent(startUrl)}` : base;
}

/**
 * Every link the frame needs. `organisationSettings` only for admins and
 * owners of the Suite organisation: the entry is hidden for everybody else.
 * Sign out goes to the Suite, which ends the session for every product (a
 * Lab never writes the sign-in cookie).
 */
export function shellLinks(input: {
  platformUrl: string | null | undefined;
  isOrgAdmin: boolean;
  /** Absolute URL of this Lab's start page, or `null` when unknown. */
  startUrl: string | null;
}): ShellLinks {
  // The frame's types want a string for "Back to Suite" and "Sign out": the
  // empty one leads nowhere. Every optional link is left out.
  const suite = suiteBaseUrl(input.platformUrl) ?? "";
  return {
    suite,
    profile: suite ? `${suite}/settings/profile` : undefined,
    organisationSettings: suite && input.isOrgAdmin ? `${suite}/admin/organisation` : undefined,
    help: HELP_URL,
    signOut: suite ? `${suite}/logout` : "",
    switchAccount: switchAccountUrl(suite, input.startUrl),
  };
}

/** Owners and admins of the Suite organisation see "Organisation settings". */
export function isOrganisationAdmin(orgRole: string | null | undefined): boolean {
  return orgRole === "owner" || orgRole === "admin";
}

/**
 * Absolute URL of this Lab's start page ("/"): the configured app URL
 * (NEXT_PUBLIC_APP_URL), or `null` when it is not set. Never derived from
 * the request's Host or X-Forwarded-* headers: the caller controls those.
 */
export function appStartUrl(appUrl: string | null | undefined): string | null {
  const configured = (appUrl ?? "").trim().replace(/\/+$/, "");
  return configured ? `${configured}/` : null;
}
