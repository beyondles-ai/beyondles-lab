import { LAB_DEV_PORT } from "@/lib/lab";

/**
 * The Lab's two own addresses (docs/FRAME.md 7c, block 29). Plain functions
 * on settings only, so the edge middleware can use them too.
 *
 * 1. `publicBaseUrl()`: the address people and other services see, from
 *    NEXT_PUBLIC_APP_URL. Every absolute link goes here: links in mails,
 *    share links, embed snippets, callbacks. A public page under a verified
 *    customer domain (src/lib/customer-domains.ts) links relatively or to
 *    this address, never to a host taken from the request.
 * 2. `selfBaseUrl()`: the address a server uses to call ITSELF inside its
 *    container (the MCP self-call, an embed lookup in the middleware). It
 *    never goes through the tunnel and never comes from the request: the
 *    Host header belongs to the caller. Order: the setting
 *    MCP_SELF_BASE_URL (historic name, it is the Lab's self address for
 *    every self-call), then the loopback on PORT (the container sets 3000),
 *    then the loopback on LAB_DEV_PORT (`next dev`, check 35g).
 *
 * This file is the only place under src/ with a loopback literal.
 */

type Env = Readonly<Record<string, string | undefined>>;

function trimSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

/** NEXT_PUBLIC_APP_URL without the trailing slash, or null when it is not a valid http(s) address. */
export function publicBaseUrl(env: Env = process.env): string | null {
  const raw = env.NEXT_PUBLIC_APP_URL?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return trimSlash(url.origin + url.pathname);
  } catch {
    // A broken setting is no address; the caller answers with its configuration error.
    return null;
  }
}

/** The in-container address for a call of the Lab to itself. */
export function selfBaseUrl(env: Env = process.env): string {
  const override = env.MCP_SELF_BASE_URL?.trim();
  if (override) return trimSlash(override);
  const port = env.PORT?.trim();
  if (port && /^\d{1,5}$/.test(port)) return `http://127.0.0.1:${port}`;
  return `http://127.0.0.1:${LAB_DEV_PORT}`;
}
