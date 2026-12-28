import { ALL_SCOPES, FULL_ACCESS } from "@/lib/scopes";

/**
 * What the leak suite puts on the keys that may do everything (`keyScopes` of
 * the access kit): every box of the key form, and the old mark of full access
 * that keys from before still carry. A Lab whose form offers a word that is not
 * in `ALL_SCOPES` adds it here. `tests/unit/key-scopes.test.ts` compares this
 * with `src/lib/scopes.ts` and reads every call of the suite.
 */
export const KEY_SCOPES: readonly string[] = [...ALL_SCOPES, FULL_ACCESS];
