import "server-only";

import { cache } from "react";
import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { carriesOtherProof } from "@/lib/credential";
import { AccessRefusedError, AccessUnavailableError, emergencyCaller, type Caller, type PrincipalsMode } from "@/lib/platform-client/core/access-list";
import { resolvePersonAccess } from "@/lib/platform-client/core/decide";
import type { AccessDenyReason, DoorState } from "@/lib/platform-client/core/types";
import {
  SessionUnavailableError,
  getAuthToken,
  getSessionState,
  organisationDisplayName,
  type PlatformSession,
} from "@/lib/auth";
import { db } from "@/lib/db";
import { cleanOrganisationName, isPlaceholderOrganisationName } from "@/lib/organisation-name";
import { getLabGate, type LabGate } from "@/lib/platform-access";
import { door, localJwtActive, platformUrl } from "@/lib/platform/door";
import { appStartUrl } from "@/lib/suite-url";
import {
  PRODUCT,
  UNGOVERNED,
  accessClient,
  hasProductAccess,
  isProductAdmin,
  localAccessContext,
  personCaller,
  type AccessContext,
} from "@/lib/platform/access";

/**
 * Tenant guard AND access — the only place where an organisation is
 * determined. The whole service layer takes `organisationId` as a MANDATORY
 * argument and filters every query by it, plus the container filter from
 * `src/lib/access-rules.ts`.
 *
 * THREE levels, never to be confused:
 *  1. Is this Lab released for this account at all? — the SUITE (`getLabGate`).
 *  2. May this person use this Lab? — the PLATFORM (`productRole`, `governed`).
 *  3. What does she see and change in it? — the CONTAINER on the single row,
 *     together with collections and individual grants from the platform.
 *
 * Levels 1 and 2 are decided by the shared decision of
 * beyondles-ai/beyondles-shared (`core/decide.ts` `resolvePersonAccess`):
 * token, gate, door, platform, in that order. Level 1 wins in every door
 * state; with the door `unconfigured` or `off` nobody gets a context (policy
 * P1); the local context exists only in the door state `local`.
 */

export interface OrgContext {
  session: PlatformSession;
  organisationId: string;
  gate: LabGate;
  /** `null` always and only means NO access. */
  access: AccessContext | null;
  token: string | null;
  /** Why `access` is `null`; `null` when access was granted. */
  denied: AccessDenyReason | null;
  /** The door state the decision was taken in. */
  doorState: DoorState;
}

export interface AccessGrantedContext extends OrgContext {
  access: AccessContext;
  /** Who asks, for the access lists (Dev #453). */
  caller: Caller;
  isAdmin: boolean;
}

const NO_GATE: LabGate = { allowed: false, reason: "blocked", lab: null };

/**
 * The Suite login. With `returnPath` (a path on this Lab, e.g. "/notes/abc")
 * the Suite sends the person back there after signing in, the same
 * `callbackUrl` the middleware builds for a missing cookie. A value that is
 * not a plain local path ("//host", "/\host") is ignored.
 *
 * No production fallback (docs/FRAME.md 2): without NEXT_PUBLIC_PLATFORM_URL
 * there is no Suite to send anybody to, and the answer is `null`. Callers
 * show the configuration error instead, like the middleware's 503.
 */
export function loginUrl(returnPath?: string | null, appBase?: string | null): string | null {
  const suite = platformUrl();
  if (!suite) return null;
  const login = `${suite}/login`;
  const base = appBase?.trim().replace(/\/+$/, "");
  if (!base || !returnPath || !/^\/(?![/\\])/.test(returnPath)) return login;
  // Dev #496: the page keeps its query string; longer than 2048 characters
  // returns to the home page.
  const local = returnPath.length <= 2048 ? returnPath : "/";
  return `${login}?callbackUrl=${encodeURIComponent(`${base}${local}`)}`;
}

/**
 * The Lab page and base URL of the current request, for the login callback.
 * The middleware sets `x-lab-pathname` (overwriting any client value). The
 * base is the configured NEXT_PUBLIC_APP_URL only, never the Host or
 * X-Forwarded-* headers of the request. Outside a request there are no
 * headers and the login stays plain.
 */
async function requestReturnTarget(): Promise<{ path: string | null; base: string | null }> {
  const base = appStartUrl(process.env.NEXT_PUBLIC_APP_URL);
  try {
    const head = await headers();
    return { path: head.get("x-lab-pathname"), base };
  } catch {
    return { path: null, base: null };
  }
}

/**
 * The signed-in session, or a redirect to the Suite login (back to this page).
 * When the Suite could not be asked it throws `SessionUnavailableError`
 * instead: the error page offers "try again", never a login loop.
 */
export async function requireSession(): Promise<PlatformSession> {
  const result = await getSessionState();
  if (result.state === "unavailable") {
    console.error("[rbac] session=unavailable: the Suite could not be asked; answering try again, not the login.");
    throw new SessionUnavailableError();
  }
  const session = result.state === "ok" ? result.session : null;
  if (!session) {
    const target = await requestReturnTarget();
    const login = loginUrl(target.path, target.base);
    if (!login) throw new Error("NEXT_PUBLIC_PLATFORM_URL is not configured: there is no Suite login to send the person to.");
    redirect(login);
  }
  return session;
}

/**
 * Session + gate + platform context, without deciding where to send anybody.
 * `fresh` asks the platform past its 60 s cache: for an action that mints a
 * credential (an API key), so a key is never minted from a session whose
 * token the platform already refuses (HOST-CONTRACT section 4).
 */
async function loadOrg(fresh: boolean): Promise<OrgContext> {
  return loadOrgOf(await requireSession(), fresh);
}

async function loadOrgOf(session: PlatformSession, fresh: boolean): Promise<OrgContext> {
  const token = (await getAuthToken())?.trim() || null;
  const state = door();

  // No Suite address outside local mode is a configuration error of this
  // server, not a closed gate: "unavailable" (try again, tell the operator),
  // never "blocked", and nobody is asked. Nobody gets in either way.
  if (!localJwtActive() && !platformUrl()) {
    console.error("[rbac] access=unavailable: NEXT_PUBLIC_PLATFORM_URL is not configured.");
    return {
      session,
      organisationId: session.organisationId,
      gate: { allowed: false, reason: "unreachable", lab: null },
      token,
      doorState: state.state,
      access: null,
      denied: "unavailable",
    };
  }

  const outcome = await resolvePersonAccess({
    token,
    session,
    door: state,
    me: (value) => (fresh ? accessClient.me(value, { fresh: true }) : accessClient.me(value)),
    gate: getLabGate,
    ungoverned: UNGOVERNED,
    product: PRODUCT,
  });

  const base = {
    session,
    organisationId: session.organisationId,
    gate: outcome.gate ?? { ...NO_GATE },
    token,
    doorState: outcome.doorState,
  };
  if (!outcome.ok) return { ...base, access: null, denied: outcome.reason };

  // The organisation of the signed-in TOKEN is the truth for every query. A
  // platform answer for another organisation is never acted upon.
  if (outcome.access.organisationId.toLowerCase() !== session.organisationId.toLowerCase()) {
    console.error("[rbac] platform answered /api/access/me with a different organisation than the session token — refusing.");
    return { ...base, access: null, denied: "unavailable" };
  }
  return { ...base, access: { ...outcome.access, organisationId: session.organisationId }, denied: null };
}

/** Session + gate + platform context, without deciding. Cached per request. */
export const requireOrg = cache(async (): Promise<OrgContext> => loadOrg(false));

function granted(ctx: OrgContext): ctx is OrgContext & { access: AccessContext } {
  return ctx.gate.allowed && ctx.access !== null && hasProductAccess(ctx.access);
}

/** The cookie AND another proof count as a token: nobody is present (contract 8.1). */
function modeOf(head: Pick<Headers, "get">): PrincipalsMode {
  return carriesOtherProof(head) ? "token" : "session";
}

/** The person of a page or an action. Without readable headers nobody counts as present. */
async function sessionCaller(access: AccessContext): Promise<Caller> {
  let mode: PrincipalsMode = "token";
  try {
    mode = modeOf(await headers());
  } catch {
    // Outside a request: the person's rights, but not the person at the screen.
  }
  return personCaller(access, { mode });
}

async function enter(ctx: OrgContext & { access: AccessContext }): Promise<AccessGrantedContext> {
  await ensureOrganisation(ctx.session);
  return { ...ctx, caller: await sessionCaller(ctx.access), isAdmin: isProductAdmin(ctx.access) };
}

/** Does this write come from a page of this Lab? Only the browser's own word or our configured address counts. */
function fromThisSite(request: Request): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site !== null) return site === "same-origin";
  const origin = request.headers.get("origin");
  const own = process.env.NEXT_PUBLIC_APP_URL?.trim();
  if (!origin || !own) return false;
  try {
    return new URL(own).origin === origin;
  } catch {
    return false;
  }
}

/**
 * The caller behind the Suite cookie, for `/api/access` (Dev #453): the same
 * session, gate and platform answer as every page, without a redirect.
 *
 *  - `null`: nobody is signed in.
 *  - `AccessRefusedError` (403): no access to this Lab, or a write that does not
 *    come from a page of this Lab.
 *  - `AccessUnavailableError` (503): the Suite or the platform could not be
 *    asked. Never an empty caller.
 */
export async function requireSessionCaller(request: Request): Promise<Caller | null> {
  if (!["GET", "HEAD", "OPTIONS"].includes(request.method.toUpperCase()) && !fromThisSite(request)) {
    throw new AccessRefusedError("HUMAN_ONLY", "Changes are accepted from the pages of this Lab only.");
  }
  const found = await getSessionState();
  if (found.state === "unavailable") throw new AccessUnavailableError();
  if (found.state !== "ok") return null;

  const ctx = await loadOrgOf(found.session, false);
  if (granted(ctx)) return personCaller(ctx.access, { mode: modeOf(request.headers) });
  if (ctx.denied === "unauthenticated") return null;
  if (ctx.denied === "unavailable" || ctx.gate.reason === "unreachable") throw new AccessUnavailableError();
  throw new AccessRefusedError("FORBIDDEN");
}

/**
 * The organisation admin of the emergency route (Dev #453, contract 13.3): he
 * may end what everybody in the company can see also WITHOUT access to this
 * Lab, so the gate and the product role are not asked. The platform is asked
 * now, not from its cache.
 *
 * Answers as `requireSessionCaller`; everybody who is no organisation admin is
 * refused.
 */
export async function requireEmergencyCaller(request: Request): Promise<Caller | null> {
  if (!fromThisSite(request) || carriesOtherProof(request.headers)) {
    throw new AccessRefusedError("HUMAN_ONLY", "Changes are accepted from the pages of this Lab only.");
  }
  const found = await getSessionState();
  if (found.state === "unavailable") throw new AccessUnavailableError();
  if (found.state !== "ok") return null;
  const { session } = found;

  if (door().state === "local") return emergencyCaller({ ...localAccessContext(session), source: "local" }, session);
  const answer = await accessClient.me((await getAuthToken())?.trim() || null, { fresh: true });
  if (answer.status === "unauthenticated") return null;
  if (answer.status === "denied") throw new AccessRefusedError("FORBIDDEN");
  if (answer.status !== "ok") throw new AccessUnavailableError();
  if (answer.context.organisationId.toLowerCase() !== session.organisationId.toLowerCase()) throw new AccessUnavailableError();
  return emergencyCaller(answer.context, session);
}

/**
 * The entry for every page and action of the signed-in area: redirects
 * without a session, sends people without access to the notice page, and
 * creates the organisation mirror on the very first visit.
 */
export async function requireAccess(): Promise<AccessGrantedContext> {
  const ctx = await requireOrg();
  if (!granted(ctx)) redirect("/kein-zugriff");
  return enter(ctx);
}

/** Like requireAccess, but `null` instead of a redirect (for actions). */
export async function requireAccessOrNull(): Promise<AccessGrantedContext | null> {
  const ctx = await requireOrg();
  return granted(ctx) ? enter(ctx) : null;
}

/**
 * Like requireAccessOrNull, but the platform is asked NOW, not from its 60 s
 * cache. For actions that mint a credential (creating an API key).
 */
export async function requireFreshAccessOrNull(): Promise<AccessGrantedContext | null> {
  const ctx = await loadOrg(true);
  return granted(ctx) ? enter(ctx) : null;
}

/**
 * Mirror row of the Suite organisation; name and slug follow the Suite. A new
 * row takes the display name (the slug when the Suite sent no name). An
 * existing row is written only when something changed, and a real name is
 * never replaced by the slug: without an organisation name from the Suite the
 * name changes only while it is still a placeholder (the id or the old slug).
 */
export async function ensureOrganisation(session: PlatformSession): Promise<void> {
  const id = session.organisationId;
  const slug = session.organisationSlug;
  const existing = await db.organisation.findUnique({ where: { id } });
  if (!existing) {
    await createIfMissing(() =>
      db.organisation.upsert({
        where: { id },
        create: { id, slug, name: organisationDisplayName(session) },
        update: {},
      }),
    );
    return;
  }
  const data: { slug?: string; name?: string } = {};
  if (existing.slug !== slug) data.slug = slug;
  const suiteName = session.organisationName?.trim();
  const placeholder = isPlaceholderOrganisationName(existing) || existing.name === existing.slug;
  const name = suiteName || (placeholder ? slug : existing.name);
  if (name !== existing.name) data.name = name;
  if (Object.keys(data).length === 0) return;
  await db.organisation.update({ where: { id }, data });
}

/**
 * Mirror row for a caller WITHOUT a Suite session: an on-behalf token or a
 * registered bearer token names the organisation id, and a verified check
 * may carry its name. With a usable name (`cleanOrganisationName`: never an
 * id shape, never the id itself) the row is created with it, and a stored
 * placeholder (the id) is replaced by it; a real stored name is never
 * overwritten here. Without a name the row is created with id = slug = name
 * as before; that placeholder is never shown (`organisationNameOrNull`), and
 * a later Suite sign-in or verified contact fills in the name.
 */
export async function ensureOrganisationById(
  organisationId: string,
  verifiedName?: string | null,
  /** `create: false` (a read) only names an existing placeholder row. */
  options: { create?: boolean } = {},
): Promise<void> {
  const name = cleanOrganisationName(verifiedName, [organisationId]);
  if (options.create === false && !name) return;
  if (name) {
    const existing = await db.organisation.findUnique({ where: { id: organisationId } });
    if (existing) {
      if (isPlaceholderOrganisationName(existing)) {
        await db.organisation.update({ where: { id: organisationId }, data: { name } });
      }
      return;
    }
    if (options.create === false) return;
  }
  await createIfMissing(() =>
    db.organisation.upsert({
      where: { id: organisationId },
      create: { id: organisationId, slug: organisationId, name: name ?? organisationId },
      update: {},
    }),
  );
}

/** Prisma's code for a unique-constraint violation. */
export function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "P2002";
}

/**
 * Runs a "create if missing" write (an upsert or a create) so that parallel
 * requests of the same new person or organisation are safe. A page load fires
 * many requests at once; each sees "no row", each tries to create it, the
 * database lets one win and refuses the others with P2002 (Prisma does not
 * turn every upsert into one atomic statement). Losing that race means the row
 * now exists, which is what the caller wanted, so P2002 resolves to `null`;
 * re-read the row if you need it. Every other error is thrown. Use it for every
 * create-if-missing of a mirror row in a Lab (user, organisation, membership).
 */
export async function createIfMissing<T>(write: () => Promise<T>): Promise<T | null> {
  try {
    return await write();
  } catch (error) {
    if (isUniqueViolation(error)) return null;
    throw error;
  }
}
