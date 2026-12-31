import "server-only";

import { AsyncLocalStorage } from "node:async_hooks";

import {
  AccessUnavailableError,
  createAccessProductClient,
  type AccessProductClient,
} from "@/lib/platform-client/core/access-list";
import type { DoorConfig } from "@/lib/platform-client/core/types";
import { readDoorConfig } from "@/lib/platform/door";
import { createOnBehalfClient } from "@/lib/platform/on-behalf";
import { assertMayTell } from "@/server/access/maintenance";

/**
 * How this Lab asks another product about a thing that works with one of its own
 * (Dev #453, contract 13.7): "can anybody but this person use it?" when a person
 * is erased (18.1). No setting of its own: the platform says where a product
 * lives (`GET /api/registry/products`) and signs the short on-behalf token.
 *
 * Whoever cannot be asked has not said anything. Every failure here ends in
 * `AccessUnavailableError`, and nothing is decided on it: a deletion answers "not
 * done", an offboarding `503 ACCESS_UNAVAILABLE`, and the same call asks again.
 */

/**
 * Whose things can use a thing of this Lab: a Capability (`cap:…`) belongs to
 * Beyondles HorAIzon. A use by any other product cannot be asked about, and then
 * nothing is decided: name every product here that can work with a thing of this
 * Lab, or a person with such a thing can neither leave nor be deleted.
 */
export const USING_PRODUCTS: readonly string[] = ["horaizon"];

const REGISTRY_TIMEOUT_MS = 5_000;
const REGISTRY_TTL_MS = 5 * 60_000;

/** Every product with an address in this environment. Throws when the platform does not say. */
async function readAddresses(
  door: DoorConfig,
): Promise<ReadonlyMap<string, string>> {
  const response = await fetch(`${door.baseUrl}/api/registry/products`, {
    headers: { "X-API-Key": door.apiKey, Accept: "application/json" },
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
  });
  type Answer = { success?: unknown; data?: { products?: unknown } } | null;
  const body = (await response.json()) as Answer;
  const rows = body?.data?.products;
  if (!response.ok || body?.success !== true || !Array.isArray(rows))
    throw new AccessUnavailableError("The product registry gave no answer.");
  const addresses = new Map<string, string>();
  for (const row of rows as ({ key?: unknown; baseUrl?: unknown } | null)[])
    if (typeof row?.key === "string" && typeof row.baseUrl === "string")
      addresses.set(row.key, row.baseUrl);
  return addresses;
}

function clientFor(door: DoorConfig): AccessProductClient {
  const tokens = createOnBehalfClient({
    platformApiUrl: door.baseUrl,
    apiKey: door.apiKey,
  });
  let known: { at: number; addresses: ReadonlyMap<string, string> } | null =
    null;
  const asksFirst = new AsyncLocalStorage<() => Promise<void>>();
  const client = createAccessProductClient({
    // A token and a person's id go to the address of the registry and to no other.
    fetch: async (url, init) => {
      await asksFirst.getStore()?.();
      return fetch(url, { ...init, redirect: "error" });
    },
    async target({ product, organisationId, userId }) {
      if (!USING_PRODUCTS.includes(product)) return null;
      if (known === null || Date.now() - known.at >= REGISTRY_TTL_MS)
        known = { addresses: await readAddresses(door), at: Date.now() };
      const baseUrl = known.addresses.get(product);
      if (!baseUrl) return null;
      const call = { audience: product, organisationId };
      const token = await tokens.getToken(
        // Always "person", also for a caller by key. A yes is given or asked for only after a click at
        // the screen (the shared package refuses the rest before it comes here), and a move by key
        // tells the circle only where nobody is missing. No product takes a consent from a key token.
        userId === null ? call : { ...call, userId, origin: "person" },
      );
      return { baseUrl, token };
    },
  });
  return {
    ...client,
    // The one call that opens something at the other product, for people of a list that may never be
    // saved here. So it asks whether the writes are open, after the address and the token were fetched.
    registerConsents: (product, organisationId, userId, body) =>
      asksFirst.run(
        () => assertMayTell(organisationId),
        () => client.registerConsents(product, organisationId, userId, body),
      ),
  };
}

let built: { key: string; client: AccessProductClient } | null = null;

/** One client per setting, or `undefined` without the platform door: then nobody can be asked. */
export function accessProducts(): AccessProductClient | undefined {
  const door = readDoorConfig();
  if (door === null) return undefined;
  const key = JSON.stringify([door.baseUrl, door.apiKey]);
  if (built?.key !== key) built = { key, client: clientFor(door) };
  return built.client;
}

/** Tests only: forget addresses and tokens. */
export function resetAccessProductsForTests(): void {
  built = null;
}
