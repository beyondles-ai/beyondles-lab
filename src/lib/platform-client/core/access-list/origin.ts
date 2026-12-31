/**
 * What stands behind a call that is passed on to another product.
 *
 * A personal key acts as a member (8.2; owner, 29 December 2026). The next product cannot see the key
 * in a plain token and would give the full rights of the person back. So the origin travels: a call
 * that came in by key goes out with a key token, one product further and every product after it.
 */
import { isUuid } from "./executor";
import { AccessUsageError, type Caller } from "./types";

/** The member `origin` of a token request (`OnBehalfOrigin` in doors, `BrainOrigin` in brain-client). */
export type CallOrigin = "person" | { readonly keyId: string; readonly scopes: readonly string[] };

function noOrigin(message: string): AccessUsageError {
  return new AccessUsageError("NO_ORIGIN", message);
}

/**
 * The origin of a call made in the name of the person behind `caller`.
 *
 * `scopes` are the words this call needs at the TARGET (`brain:read`), not those of the key here.
 * They count for a key only; a plain token carries none.
 *
 * Throws for whoever is no person (a chat and a run pass on with an `onward` request, a company key
 * and a job have no person) and for a reduced person nobody gave an id: as `"person"` the admin roles
 * would be back at the next product.
 */
export function originOf(caller: Caller, scopes: readonly string[]): CallOrigin {
  if (caller.callerKind !== "human" || caller.personUserId === null || caller.emergency === true) {
    throw noOrigin(`A call of the kind "${caller.callerKind}" is not passed on in the name of a person.`);
  }
  if (caller.keyId === null) {
    if (caller.actsAsMember !== true) return "person";
    throw noOrigin("This person acts as a member and no key is named. Give principalsOf the id of the key or of the sign-in.");
  }
  const keyId = caller.keyId.trim().toLowerCase();
  if (!isUuid(keyId)) throw noOrigin("The id behind this call is no uuid, and the platform takes no other.");
  if (scopes.length === 0) throw noOrigin("A call by key names the scopes it needs at the target.");
  return { keyId, scopes: [...scopes] };
}
