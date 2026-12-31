import {
  createConnectionsClient,
  type ConnectionsClient,
} from "@/lib/doors/connections-client";
import { readDoorConfig } from "@/lib/platform/door";
import { labEnvironment, type LabEnvironment } from "@/lib/platform/memory";
import { createOnBehalfClient } from "@/lib/platform/on-behalf";

/**
 * This Lab's thin wrapper on the shared client for Beyondles Connections
 * (`src/lib/doors/connections-client.ts`, generated from beyondles-shared, never
 * edited here): the address of this environment and the token client. A Lab
 * holds no key of Connections; every call carries a short on-behalf token with
 * audience `connections` from the platform. Who may use which connection is
 * decided there and in Connections, never here.
 *
 * `null` means "nobody can tell", never "no": `CONNECTIONS_URL` is not set (or
 * not usable here), or the platform door that issues the token is missing. A
 * job waits and a page says that connections cannot be reached. NEVER read it
 * as "the connection is gone": copies of its data are deleted on the answer
 * `disconnected` of the client alone.
 *
 * Node runtime only, never in a browser bundle.
 */

type Env = Record<string, string | undefined>;

/** Written out as `process.env.NAME`: `tests/unit/deployment-env.test.ts` reads exactly that form. */
function currentEnv(): Env {
  return {
    ...process.env,
    CONNECTIONS_URL: process.env.CONNECTIONS_URL,
    ON_BEHALF_ISSUER: process.env.ON_BEHALF_ISSUER,
    PLATFORM_API_URL: process.env.PLATFORM_API_URL,
    PLATFORM_API_KEY: process.env.PLATFORM_API_KEY,
  };
}

/** "staging" as a word of its own in a host name. A production Lab never points there. */
const STAGING_HOST = /(^|[.-])staging([.-]|$)/;

/**
 * An address of Beyondles. Without "staging" in it, it is production, and a
 * staging Lab never points there. No list of hosts: Connections has an old and a
 * new address, and a frame file names no key of a product
 * (`tests/unit/frame-any-lab-key.test.ts`).
 */
const BEYONDLES_HOST = /(^|\.)beyondles\.(ai|com)$/;

/** The client's own rule for an address, asked from the client, so the two cannot differ. */
function refusedByClient(url: string): boolean {
  const none = () => {
    throw new Error("no token: only the address is checked");
  };
  try {
    createConnectionsClient({
      baseUrl: url,
      tokens: { getToken: none, forget: none, clear: none },
    });
    return false;
  } catch {
    return true;
  }
}

/**
 * Why this address is not Connections for this environment, or `null` when it is
 * acceptable. The reason never repeats the address: it may hold a password.
 */
export function connectionsAddressProblem(
  url: string,
  environment: LabEnvironment,
): string | null {
  if (refusedByClient(url))
    return "it has to be an https address (plain http only to this computer), without a user, a query or a fragment.";
  const host = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
  if (
    environment === "staging" &&
    BEYONDLES_HOST.test(host) &&
    !STAGING_HOST.test(host)
  )
    return "it is the production Connections; a staging Lab talks to staging only.";
  if (environment === "production" && STAGING_HOST.test(host))
    return "it is a staging address; a production Lab talks to production only.";
  return null;
}

let cached: { key: string; client: ConnectionsClient } | null = null;
let reported: string | null = null;

/**
 * The client of this process, or `null` while nobody can tell (see above).
 * Created on the first call and again when a setting changed.
 */
export function connections(env: Env = currentEnv()): ConnectionsClient | null {
  const url = env.CONNECTIONS_URL?.trim() ?? "";
  const door = readDoorConfig(env);
  if (!url || !door) return null;
  const problem = connectionsAddressProblem(url, labEnvironment(env));
  if (problem) {
    // Once per setting: a wrong address must be seen, not only be silent.
    if (reported !== url)
      console.warn(`[connections] CONNECTIONS_URL is not used: ${problem}`);
    reported = url;
    return null;
  }
  const key = JSON.stringify([url, door.baseUrl, door.apiKey]);
  if (cached?.key === key) return cached.client;
  const client = createConnectionsClient({
    baseUrl: url,
    tokens: createOnBehalfClient({
      platformApiUrl: door.baseUrl,
      apiKey: door.apiKey,
    }),
  });
  cached = { key, client };
  return client;
}

/** Tests only: forget the cached client. */
export function resetConnectionsForTests(): void {
  cached = null;
  reported = null;
}
