import type { BearerVerifier } from "@/lib/bearer-door";

/**
 * Lab-owned: the extra Bearer tokens this Lab accepts (docs/FRAME.md 7c,
 * check 35h). Empty by default: only Lab keys, Beyondles keys and platform
 * on-behalf tokens.
 *
 * Only factory calls from `@/lib/bearer-door` belong here, nothing inline:
 *
 *   import { oauthDoorVerifier, suiteSessionVerifier } from "@/lib/bearer-door";
 *   import { oauthDoor } from "@/lib/oauth"; // createOAuthDoor from @/lib/oauth-door
 *
 *   export const BEARER_VERIFIERS: readonly BearerVerifier[] = [
 *     oauthDoorVerifier({ name: "oauth", door: oauthDoor, doors: ["v1", "mcp"], scopes: ["read", "write"] }),
 *     suiteSessionVerifier({ name: "suite-session", doors: ["v1"], scopes: ["read", "write"] }),
 *   ];
 *
 * Register only what the Lab accepted before. Every function still checks
 * its own scopes, the release gate and the person's access.
 */
export const BEARER_VERIFIERS: readonly BearerVerifier[] = [];
