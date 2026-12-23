import { readDoorConfig } from "@/lib/platform/door";
import { LAB_KEY, LAB_NAME } from "@/lib/lab";

/**
 * Self-registration at the platform: `POST /api/registry/self`, once per start.
 *
 * A Lab used to need two manual migrations (a `products` row at the platform, a `labs` row in the
 * Suite) and an edit of a list in the Suite before anybody could see it. Now the Lab says on every
 * start "I exist, my name is …, I live at …", with its own service key. The platform files it in
 * its product registry; the Suite reads the registry and creates the Lab's release switch closed.
 * Releasing the Lab for an organisation stays a deliberate step under /operator/labs.
 *
 * What the platform accepts from a Lab is narrow on purpose: kind `lab`, its name, addresses that
 * are still empty. The key is the service key's name, never a body field, so a Lab can only
 * register itself. Protection, role labels and stored addresses are never changed this way.
 *
 * NEVER THROWS AND NEVER BLOCKS THE START. Without a platform door (local development, CI) it does
 * nothing; a refused or failed call is logged once and retried a few times, then given up until the
 * next start. The Lab works either way: registration is about being listed, not about access.
 *
 * TAKING THIS FILE OVER INTO A LAB needs at least three files in one commit: this one,
 * `scripts/support/frame-manifest.json` (its digest, block 18) and
 * `tests/unit/platform-register.test.ts`. A Lab's older copy of that test expects the older rule
 * and goes red. The template's manifest may also carry newer digests of other frame files (for
 * example `llm.ts` and `media.ts` next to this one): copy every frame file that block 18 then
 * names, each with its unit test (for those two `tests/unit/platform-doors.test.ts` and
 * `tests/unit/platform-media-jobs.test.ts`), in the same commit, until it passes.
 */

const TIMEOUT_MS = 10_000;
const RETRY_DELAYS_MS = [5_000, 15_000, 45_000];

type Env = Record<string, string | undefined>;

export interface RegistrationBody {
  name: string;
  kind: "lab";
  baseUrl?: string;
  toolDoorUrl?: string;
  toolDoorProtocol?: "mcp";
}

export type RegistrationResult =
  | { ok: true; outcome: string }
  | { ok: false; status: number; code: string; retry: boolean };

/**
 * A loopback host by the platform's own rule (platform-api `src/registry/local-addresses.js`
 * `isLoopbackHost`; keep both equal): `localhost`, every name under `.localhost` (a trailing dot
 * does not matter), 127.0.0.0/8 and the IPv6 loopback. `host` is the `URL.hostname` of an http(s)
 * address, so it is lower case, other IPv4 spellings (`127.1`, `2130706433`) read `127.0.0.1` and
 * every spelling of `::1` reads `[::1]`. Not loopback, as at the platform: `0.0.0.0`, the
 * IPv4-mapped `[::ffff:7f00:1]`, `host.docker.internal` and Compose service names.
 */
function isLoopbackHost(host: string): boolean {
  const name = host.replace(/\.$/, "");
  return (
    name === "localhost" ||
    name.endsWith(".localhost") ||
    /^127(\.\d{1,3}){3}$/.test(name) ||
    name === "[::1]"
  );
}

/** `raw` as an http(s) URL, or null. */
function httpUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/**
 * Does the platform door itself run on this machine (a local platform)? Only such a platform may
 * accept a loopback address: a platform on a server refuses it with 400 (platform-api-14, card
 * #446), and a 400 is final, so the Lab would not be listed at all.
 *
 * The platform decides by its own `PLATFORM_ENVIRONMENT=local`, which the Lab cannot see; the
 * address it calls is the only sign. A platform reached as `host.docker.internal` or by a Compose
 * service name looks like any other server on the network and therefore does not count as local.
 */
function platformIsLocal(env: Env): boolean {
  const url = httpUrl(env.PLATFORM_API_URL?.trim() ?? "");
  return url !== null && isLoopbackHost(url.hostname);
}

/**
 * The public address this Lab may send, or (`leftOut`) why `NEXT_PUBLIC_APP_URL` is not sent.
 * Neither when the variable is not set.
 *
 * The platform refuses addresses outside *.beyondles.ai and plain http outside loopback, and a
 * platform on a server refuses loopback as well. Such an address is left out instead of sent: a
 * refused body would cost the whole registration, and the name alone is enough to be listed. A
 * Lab running on a developer's machine against api-staging therefore registers by name only; an
 * address stored earlier stays as it is.
 *
 * `leftOut` goes into the log: it names the origin at most, never a path, a query or a password.
 */
function ownAddress(env: Env): { origin?: string; leftOut?: string } {
  const raw = env.NEXT_PUBLIC_APP_URL?.trim().replace(/\/+$/, "");
  if (!raw) return {};
  const url = httpUrl(raw);
  if (!url) return { leftOut: "is not an http(s) address" };
  const { hostname: host, origin } = url;
  if (isLoopbackHost(host)) {
    if (platformIsLocal(env)) return { origin };
    return {
      leftOut: `(${origin}) is a loopback address and PLATFORM_API_URL is not`,
    };
  }
  const onOurDomain = host === "beyondles.ai" || host.endsWith(".beyondles.ai");
  if (url.protocol === "https:" && onOurDomain) return { origin };
  return {
    leftOut: `(${origin}) is neither https on beyondles.ai nor a loopback address`,
  };
}

/** The body this Lab sends: its name and, when known, its public address and tool door. */
export function registrationBody(env: Env = process.env): RegistrationBody {
  const baseUrl = ownAddress(env).origin;
  return baseUrl
    ? {
        name: LAB_NAME,
        kind: "lab",
        baseUrl,
        toolDoorUrl: `${baseUrl}/api/mcp`,
        toolDoorProtocol: "mcp",
      }
    : { name: LAB_NAME, kind: "lab" };
}

/** One attempt. 4xx is final (fix the key or the address) except 429; 5xx and network errors may be retried. */
export async function registerOnce(
  fetchImpl: typeof fetch = fetch,
  env: Env = process.env,
): Promise<RegistrationResult | null> {
  const config = readDoorConfig(env);
  if (!config) return null;
  let res: Response;
  try {
    res = await fetchImpl(`${config.baseUrl}/api/registry/self`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": config.apiKey,
      },
      body: JSON.stringify(registrationBody(env)),
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return { ok: false, status: 0, code: "NETWORK", retry: true };
  }
  const envelope = (await res.json().catch(() => null)) as {
    success?: boolean;
    data?: { outcome?: unknown };
    error?: { code?: string };
  } | null;
  if (res.ok && envelope?.success === true) {
    return {
      ok: true,
      outcome:
        typeof envelope.data?.outcome === "string"
          ? envelope.data.outcome
          : "unknown",
    };
  }
  return {
    ok: false,
    status: res.status,
    code: envelope?.error?.code ?? `HTTP_${res.status}`,
    retry: res.status >= 500 || res.status === 429,
  };
}

/**
 * Register in the background: the first attempt now, a few retries for a platform that is still
 * starting. Resolves when done; the boot check does not await it.
 */
export async function registerInBackground(
  fetchImpl: typeof fetch = fetch,
  env: Env = process.env,
  wait: (ms: number) => Promise<void> = (ms) =>
    new Promise<void>((r) => {
      setTimeout(r, ms).unref?.();
    }),
  log: (line: string) => void = (line) => console.warn(line),
): Promise<RegistrationResult | null> {
  try {
    return await registerWithRetries(fetchImpl, env, wait, log);
  } catch (err) {
    // Last line of defence: nothing here may become an unhandled rejection at boot.
    try {
      log(
        `[${LAB_KEY}] could not register at the platform registry (0 UNEXPECTED: ${err instanceof Error ? err.message : "unknown"}).`,
      );
    } catch (logError) {
      // The injected logger itself failed: the console is the last place left.
      console.error(
        `[${LAB_KEY}] could not register at the platform registry, and the logger failed: ${logError instanceof Error ? logError.message : "unknown"}`,
      );
    }
    return null;
  }
}

async function registerWithRetries(
  fetchImpl: typeof fetch,
  env: Env,
  wait: (ms: number) => Promise<void>,
  log: (line: string) => void,
): Promise<RegistrationResult | null> {
  let result = await registerOnce(fetchImpl, env);
  for (const delay of RETRY_DELAYS_MS) {
    if (result === null || result.ok || !result.retry) break;
    await wait(delay);
    result = await registerOnce(fetchImpl, env);
  }
  // Once per start, after the attempts, and only when there is a door to register at.
  const { leftOut } = ownAddress(env);
  if (result && leftOut) {
    log(
      `[${LAB_KEY}] the platform registry gets no address and no tool door from this start: ` +
        `NEXT_PUBLIC_APP_URL ${leftOut}.`,
    );
  }
  if (result && result.ok) {
    console.log(
      `[${LAB_KEY}] registered at the platform registry (${result.outcome})`,
    );
  } else if (result) {
    log(
      `[${LAB_KEY}] could not register at the platform registry (${result.status} ${result.code}). ` +
        "The Lab works, but the Suite does not list it until a start succeeds; check the service key name.",
    );
  }
  return result;
}
