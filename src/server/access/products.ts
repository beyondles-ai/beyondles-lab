import "server-only";

import {
  AccessUnavailableError,
  createAccessProductClient,
  type AccessProductClient,
} from "@/lib/platform-client/core/access-list";
import type { DoorConfig } from "@/lib/platform-client/core/types";
import { readDoorConfig } from "@/lib/platform/door";
import { createOnBehalfClient } from "@/lib/platform/on-behalf";

/**
 * How this Lab asks another product about a thing that works with one of its own
 * (Dev #453, contract 13.7): "can anybody but this person use it?" when a person
 * is erased (18.1). No setting of its own: the platform says where a product
 * lives (`GET /api/registry/products`) and signs the short on-behalf token.
 *
 * Whoever cannot be asked has not said no. Every failure here ends in
 * `AccessUnavailableError`, and what is used then stays and is handed over.
 */

/**
 * Whose things can use a thing of this Lab: a Capability (`cap:…`) belongs to
 * Beyondles HorAIzon. Any other product is not asked, and its use counts as use
 * by others.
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
  return createAccessProductClient({
    // A token and a person's id go to the address of the registry and to no other.
    fetch: (url, init) => fetch(url, { ...init, redirect: "error" }),
    async target({ product, organisationId, userId }) {
      if (!USING_PRODUCTS.includes(product)) return null;
      if (known === null || Date.now() - known.at >= REGISTRY_TTL_MS)
        known = { addresses: await readAddresses(door), at: Date.now() };
      const baseUrl = known.addresses.get(product);
      if (!baseUrl) return null;
      const token = await tokens.getToken({
        audience: product,
        organisationId,
        ...(userId === null ? {} : { userId }),
      });
      return { baseUrl, token };
    },
  });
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
