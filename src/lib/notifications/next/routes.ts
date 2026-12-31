/**
 * notifications, next: the same-origin routes of the bell and of the Suite's notification
 * settings (platform-api `docs/notify.md` B.7.9, B.11.2; Dev #474).
 *
 * The browser never calls platform-api and there is no CORS. A product mounts these routes once,
 * `app/api/platform-notifications/[...path]/route.ts`; each request is checked here (session
 * token, same-origin write, size) and passed to the door with the product's service key AND the
 * person's token, so a product key alone can never read anybody's inbox.
 *
 *   import { cookies } from "next/headers";
 *   import { createNotificationRoutes } from "@/lib/notifications/next/routes";
 *   export const dynamic = "force-dynamic";
 *   export const { GET, POST, PUT, DELETE } = createNotificationRoutes({
 *     getToken: async () => (await cookies()).get(sessionCookieNames(process.env.AUTH_COOKIE_SUFFIX).auth)?.value ?? null,
 *   });
 *
 * `getToken` reads the token exactly like the product's own session check does, never a
 * default cookie name. Only the Suite passes `settings: true`.
 *
 * Framework-light: Web `Request` / `Response` only, no import of `next`. Works with the plain
 * `params` of Next 14 and the `params` promise of Next 15.
 */

import { field, positiveTimeout, resolveDoorConfig, writeLogOnce } from "../core/http";
import type { NotifyDoorConfig } from "../core/types";

/** Where every product mounts the routes (no product uses this name for anything else). */
export const NOTIFICATION_ROUTES_BASE = "/api/platform-notifications";

/** Largest request body passed on, in bytes. */
const MAX_BODY_BYTES = 64 * 1024;

export interface NotificationRoutesOptions {
  /** The person's Suite token for this request, read exactly like the product's own session check reads it. */
  getToken: () => Promise<string | null>;
  /** Mount the settings routes too. Only the Suite passes true. */
  settings?: boolean;
  /** Default: PLATFORM_API_URL / PLATFORM_API_KEY at call time. */
  config?: NotifyDoorConfig;
  fetchImpl?: typeof fetch;
  /** Per call to the door, default 5000. */
  timeoutMs?: number;
  /**
   * Only used when Next passes no `params` (a test, a custom server): the path is then read from
   * the URL below this base. Default `/api/platform-notifications`.
   */
  basePath?: string;
}

type Params = { path?: string[] };
/**
 * Two calls and no union: `next build` of Next 15 reads the last one and refuses `params` that may
 * be a plain object, so the handlers can be exported from a route file as they are.
 */
export interface RouteHandler {
  /** Next 14, or a test. */
  (request: Request, context: { params: Params }): Promise<Response>;
  /** Next 15. */
  (request: Request, context: { params: Promise<Params> }): Promise<Response>;
}

type Method = "GET" | "POST" | "PUT" | "DELETE";

interface Route {
  /** Path below the base, `:id` for one plain id. */
  pattern: string;
  methods: Method[];
  /** Door path below `/api/v1/notify`, `:id` filled from the request. */
  door: string;
  settings: boolean;
  /** Query parameters passed on to the door. */
  query?: string[];
  /** The door route takes the service key only (a public value): the token is not sent. */
  keyOnly?: boolean;
}

/** The route table of B.11.2. */
const ROUTES: readonly Route[] = [
  { pattern: "inbox", methods: ["GET"], door: "/me/inbox", settings: false, query: ["limit", "cursor", "unread", "locale"] },
  { pattern: "unread-count", methods: ["GET"], door: "/me/inbox/unread-count", settings: false },
  { pattern: "items/:id/read", methods: ["POST"], door: "/me/inbox/:id/read", settings: false },
  { pattern: "read-all", methods: ["POST"], door: "/me/inbox/read-all", settings: false },
  { pattern: "types", methods: ["GET"], door: "/me/types", settings: true, query: ["locale"] },
  { pattern: "preferences", methods: ["GET", "PUT"], door: "/me/preferences", settings: true },
  { pattern: "preferences/bulk", methods: ["PUT"], door: "/me/preferences/bulk", settings: true },
  { pattern: "settings", methods: ["GET", "PUT"], door: "/me/settings", settings: true },
  { pattern: "extra-email", methods: ["POST", "DELETE"], door: "/me/extra-email", settings: true },
  { pattern: "extra-email/verify", methods: ["POST"], door: "/me/extra-email/verify", settings: true },
  { pattern: "push/vapid-public-key", methods: ["GET"], door: "/webpush/vapid-public-key", settings: true, keyOnly: true },
  { pattern: "push/subscriptions", methods: ["POST", "DELETE"], door: "/me/push/subscriptions", settings: true },
  { pattern: "push/subscriptions/:id", methods: ["DELETE"], door: "/me/push/subscriptions/:id", settings: true },
  { pattern: "push/test", methods: ["POST"], door: "/me/push/test", settings: true },
];

/** An inbox item or subscription id: the door's ids are UUIDs; anything else is never sent on. */
const PLAIN_ID = /^[A-Za-z0-9-]{1,64}$/;

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}

function problem(status: number, code: string, message: string, headers?: Record<string, string>): Response {
  return json(status, { success: false, error: { code, message } }, headers);
}

function match(segments: string[], route: Route): Record<string, string> | null {
  const parts = route.pattern.split("/");
  if (parts.length !== segments.length) return null;
  const values: Record<string, string> = {};
  for (let index = 0; index < parts.length; index += 1) {
    if (parts[index].startsWith(":")) values[parts[index].slice(1)] = segments[index];
    else if (parts[index] !== segments[index]) return null;
  }
  return values;
}

async function segmentsOf(request: Request, context: { params?: Params | Promise<Params> } | undefined, basePath: string): Promise<string[]> {
  let params: Params | undefined;
  try {
    params = context?.params ? await context.params : undefined;
  } catch {
    params = undefined;
  }
  if (params && Array.isArray(params.path)) return params.path.map(String);
  const pathname = new URL(request.url).pathname;
  const base = basePath.replace(/\/+$/, "");
  if (!pathname.startsWith(`${base}/`)) return [];
  return pathname
    .slice(base.length + 1)
    .split("/")
    .filter((segment) => segment !== "")
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    });
}

/** `scheme://host[:port]` of a scheme and a host header value, or null. Default ports drop out. */
function originOf(scheme: string, host: string): string | null {
  try {
    return new URL(`${scheme}://${host}`).origin.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * A write must come from this site's own pages: `Sec-Fetch-Site: same-origin` (every current
 * browser sends it), or, without that header (older browsers), an `Origin` equal to the request's
 * origin, scheme included (B.11.2). Behind the proxy the request URL is the inner one, so the
 * origin the browser used is also built from `Host` / `X-Forwarded-Host` with the scheme of
 * `X-Forwarded-Proto`; a proxy that sends no `X-Forwarded-Proto` counts as https (every Beyondles
 * host is https only). A browser on another site cannot set those headers itself.
 */
function sameOrigin(request: Request): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site !== null) return site === "same-origin";
  const origin = request.headers.get("origin");
  if (!origin || origin === "null") return false;
  let claimed: string;
  try {
    claimed = new URL(origin).origin.toLowerCase();
  } catch {
    return false;
  }
  const allowed = new Set<string>();
  try {
    allowed.add(new URL(request.url).origin.toLowerCase());
  } catch {
    // A request without a readable URL has only its headers.
  }
  const forwardedProto = request.headers.get("x-forwarded-proto")?.split(",")[0].trim().toLowerCase();
  const scheme = forwardedProto === "http" || forwardedProto === "https" ? forwardedProto : "https";
  for (const name of ["host", "x-forwarded-host"]) {
    const value = request.headers.get(name)?.split(",")[0].trim();
    const built = value ? originOf(scheme, value) : null;
    if (built) allowed.add(built);
  }
  return allowed.has(claimed);
}

/**
 * The body as text, or null when it is larger than the limit. Read chunk by chunk from the
 * stream and given up (the stream cancelled) as soon as the limit is passed, so a large body,
 * above all a streamed one without `Content-Length`, is never held in memory.
 */
async function readBody(request: Request): Promise<string | null> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    await request.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const buffer = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    buffer.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(buffer);
}

/**
 * Door answers that are about the PRODUCT's key, not the person (B.7, B.4.6): a wrong or rotated
 * `PLATFORM_API_KEY` (401 `UNAUTHORIZED`), a key that may not read (403 `FORBIDDEN`), an
 * organisation outside the key's allow-list (403 `ORG_NOT_ALLOWED_FOR_KEY`), the settings routes
 * mounted with a non-Suite key (403 `NOTIFY_SETTINGS_SUITE_ONLY`). Passed on, the bell would take
 * the 401 for "signed out" and fall silent; so they are logged once and answered as 503
 * `NOTIFICATIONS_NOT_CONFIGURED`, and the bell shows its error state. 401 `USER_TOKEN_INVALID`
 * is the person's session and passes through, and so does 403 `NOTIFY_NOT_A_MEMBER` ("not a member"
 * on the extra-address routes, B.7.6): the door never answers `FORBIDDEN` for a person.
 */
const KEY_REFUSALS: Readonly<Record<string, number>> = {
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  ORG_NOT_ALLOWED_FOR_KEY: 403,
  NOTIFY_SETTINGS_SUITE_ONLY: 403,
};

function keyRefusal(status: number, body: unknown): string | null {
  if (status !== 401 && status !== 403) return null;
  const error = typeof body === "object" && body !== null ? (body as { error?: unknown }).error : undefined;
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  if (typeof code !== "string" || KEY_REFUSALS[code] !== status) return null;
  return code;
}

/**
 * The handlers to export from `app/api/platform-notifications/[...path]/route.ts`. Each one
 * answers every method the same way, so the four exports can be taken in one line.
 */
export function createNotificationRoutes(options: NotificationRoutesOptions): {
  GET: RouteHandler;
  POST: RouteHandler;
  PUT: RouteHandler;
  DELETE: RouteHandler;
} {
  const handle =
    (method: Method): RouteHandler =>
    async (request: Request, context: { params: Params | Promise<Params> }) => {
      try {
        return await route(method, request, context, options);
      } catch {
        return problem(503, "NOTIFICATIONS_UNAVAILABLE", "Notifications are not available right now.");
      }
    };
  return { GET: handle("GET"), POST: handle("POST"), PUT: handle("PUT"), DELETE: handle("DELETE") };
}

async function route(
  method: Method,
  request: Request,
  context: { params?: Params | Promise<Params> } | undefined,
  options: NotificationRoutesOptions,
): Promise<Response> {
  const segments = await segmentsOf(request, context, options.basePath ?? NOTIFICATION_ROUTES_BASE);
  const mounted = ROUTES.filter((entry) => !entry.settings || options.settings === true);
  const found = mounted
    .map((entry) => ({ entry, values: match(segments, entry) }))
    .filter((candidate): candidate is { entry: Route; values: Record<string, string> } => candidate.values !== null);
  if (found.length === 0) return problem(404, "NOT_FOUND", "Unknown notification route.");
  const hit = found.find((candidate) => candidate.entry.methods.includes(method));
  if (!hit) {
    const allowed = [...new Set(found.flatMap((candidate) => candidate.entry.methods))].join(", ");
    return problem(405, "METHOD_NOT_ALLOWED", "This method is not allowed here.", { Allow: allowed });
  }
  const { entry, values } = hit;
  if (values.id !== undefined && !PLAIN_ID.test(values.id)) {
    return problem(404, entry.pattern.startsWith("items") ? "NOTIFY_ITEM_NOT_FOUND" : "NOT_FOUND", "Not found.");
  }

  const write = method !== "GET";
  if (write && !sameOrigin(request)) return problem(403, "CROSS_SITE", "This request must come from this site.");

  // The session and the config are checked before a single byte of the body is read, so a caller
  // without a session never makes this server hold a body.
  let token: string | null = null;
  try {
    token = await options.getToken();
  } catch {
    token = null;
  }
  if (typeof token !== "string" || token.trim() === "") return problem(401, "UNAUTHENTICATED", "Sign in to see notifications.");

  const config = resolveDoorConfig(options.config);
  if (!config) {
    writeLogOnce(undefined, "NOTIFICATIONS_ROUTES_NOT_CONFIGURED", "notify_routes=failed code=NOTIFICATIONS_NOT_CONFIGURED");
    return notConfigured();
  }

  let body: string | undefined;
  if (write) {
    const text = await readBody(request);
    if (text === null) return problem(413, "PAYLOAD_TOO_LARGE", "The request is too large.");
    body = text.trim() === "" ? (method === "DELETE" ? undefined : "{}") : text;
  }

  let doorPath = entry.door.replace(":id", encodeURIComponent(values.id ?? ""));
  if (entry.query) {
    const incoming = new URL(request.url).searchParams;
    const query = new URLSearchParams();
    for (const name of entry.query) {
      const value = incoming.get(name);
      if (value !== null) query.set(name, value);
    }
    const text = query.toString();
    if (text) doorPath += `?${text}`;
  }

  const headers: Record<string, string> = { Accept: "application/json", "X-API-Key": config.apiKey };
  if (!entry.keyOnly) headers.Authorization = `Bearer ${token.trim()}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";

  let answer: Response;
  try {
    answer = await (options.fetchImpl ?? fetch)(`${config.platformUrl}/api/v1/notify${doorPath}`, {
      method,
      headers,
      body,
      cache: "no-store",
      signal: AbortSignal.timeout(positiveTimeout(options.timeoutMs)),
    });
  } catch {
    return problem(503, "NOTIFICATIONS_UNAVAILABLE", "Notifications are not available right now.");
  }

  const passOn: Record<string, string> = {};
  const retryAfter = answer.headers.get("retry-after");
  if (retryAfter) passOn["Retry-After"] = retryAfter;
  if (answer.status === 204) return new Response(null, { status: 204, headers: { "Cache-Control": "no-store", ...passOn } });
  const text = await answer.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // A proxy error page or an empty answer: the door did not answer as the door.
    writeLogOnce(undefined, `NOTIFICATIONS_ROUTES_BAD_ANSWER_${answer.status}`, `notify_routes=failed status=${field(answer.status)} code=BAD_RESPONSE`);
    return problem(503, "NOTIFICATIONS_UNAVAILABLE", "Notifications are not available right now.");
  }
  const refusal = keyRefusal(answer.status, parsed);
  if (refusal) {
    writeLogOnce(undefined, `NOTIFICATIONS_ROUTES_KEY_${refusal}`, `notify_routes=failed status=${answer.status} code=${field(refusal)}`);
    return notConfigured();
  }
  return json(answer.status, parsed, passOn);
}

function notConfigured(): Response {
  return problem(503, "NOTIFICATIONS_NOT_CONFIGURED", "Notifications are not set up here.");
}
