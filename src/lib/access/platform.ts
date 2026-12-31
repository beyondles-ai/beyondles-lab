import "server-only";

import { createHmac } from "node:crypto";

import { LAB_KEY } from "@/lib/lab";
import {
  accessLinks,
  createAccessPlatformClient,
  type AccessLinks,
  type AccessPlatformClient,
} from "@/lib/platform-client/core/access-list";
import { linkSecretFrom } from "@/lib/platform-client/next/access-routes";
import { readDoorConfig } from "@/lib/platform/door";

/**
 * What the access lists ask of the platform (names, checks of principals,
 * requests, events), bound to this Lab's one platform door.
 *
 * Without a door every call ends in the package's `AccessUnavailableError`
 * (503): adding somebody needs the platform, taking somebody away does not.
 */

/** No address is configured: refuse before anything is sent anywhere. */
const NO_DOOR = async (): Promise<never> => {
  throw new Error("The platform door is not configured on this server.");
};

let built: {
  address: string;
  apiKey: string;
  client: AccessPlatformClient;
} | null = null;

export function accessPlatform(): AccessPlatformClient {
  const door = readDoorConfig();
  const address = door?.baseUrl ?? "";
  const apiKey = door?.apiKey ?? "";
  // One client per setting: it remembers circles and which messages were delivered.
  if (built === null || built.address !== address || built.apiKey !== apiKey) {
    const client = createAccessPlatformClient({
      baseUrl: address,
      apiKey,
      product: LAB_KEY,
      fetch: door === null ? NO_DOOR : (url, init) => fetch(url, init),
    });
    built = { address, apiKey, client };
  }
  return built.client;
}

/** The secret behind "Copy link", derived from the platform key: no setting of its own. */
export function accessLinkSecret(): string {
  return linkSecretFrom(readDoorConfig()?.apiKey);
}

/** Makes and checks the proof in a copied link. Without a platform key no link proves anything. */
export function accessLinkProofs(): AccessLinks {
  return accessLinks({
    secret: accessLinkSecret(),
    hmac: (secret, message) =>
      createHmac("sha256", secret).update(message, "utf8").digest(),
  });
}
