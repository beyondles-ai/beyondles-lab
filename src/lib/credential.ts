import { ApiError } from "@/lib/api-errors";
import { selectVerifier, type BearerVerifier } from "@/lib/bearer-door";
import { BEARER_VERIFIERS } from "@/lib/bearer-verifiers";
import { API_KEY_PREFIX } from "@/lib/lab";
import { onBehalfBearer } from "@/lib/tool-door/obo-door";

/**
 * The one place that reads the caller's credential (docs/FRAME.md 7c, check 35a).
 *
 * In this order, each decided by a property of the value alone:
 * - `Authorization: Bearer <v>` with this Lab's `API_KEY_PREFIX` is a key.
 * - A Bearer whose JWS header names an on-behalf type is an on-behalf token.
 * - A Bearer that carries the property of ONE registered verifier
 *   (`src/lib/bearer-verifiers.ts`, check 35h) goes to that verifier only.
 * - `x-api-key: <key>` is a key (this Lab's own key or a Beyondles key).
 * - Any other Bearer is ignored (answers like no credential).
 * Two different credentials at once answer 400 `ambiguous_credential`.
 */
export type Credential =
  | { kind: "key"; value: string; via: "x-api-key" | "bearer" }
  | { kind: "on-behalf"; token: string }
  | { kind: "registered-bearer"; token: string; verifier: BearerVerifier }
  | { kind: "none" };

/** What proves a caller besides the Suite cookie, valid or not. */
const OTHER_PROOFS = ["authorization", "x-user-token", "x-api-key"];

/**
 * Does the request carry any proof besides the Suite cookie? Then it is not a
 * person at the screen (Dev #453, contract 8.1), whatever the proof is worth:
 * reading it is `readCredential`, this only asks whether it is there.
 */
export function carriesOtherProof(headers: Pick<Headers, "get">): boolean {
  return OTHER_PROOFS.some((name) => headers.get(name) !== null);
}

const AMBIGUOUS = "Send either an on-behalf token or an x-api-key, never both.";

function bearerValue(request: Request): string | null {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.get("authorization") ?? "");
  return match?.[1] ?? null;
}

export function readCredential(
  request: Request,
  verifiers: readonly BearerVerifier[] = BEARER_VERIFIERS,
): Credential {
  const headerKey = request.headers.get("x-api-key")?.trim() ?? "";
  const bearer = bearerValue(request);

  if (bearer && bearer.startsWith(API_KEY_PREFIX)) {
    if (headerKey && headerKey !== bearer) throw new ApiError(400, "ambiguous_credential", AMBIGUOUS);
    return { kind: "key", value: bearer, via: "bearer" };
  }

  const onBehalf = onBehalfBearer(request);
  if (onBehalf && "ambiguous" in onBehalf) throw new ApiError(400, "ambiguous_credential", AMBIGUOUS);
  if (onBehalf) return { kind: "on-behalf", token: onBehalf.token };

  if (bearer) {
    const verifier = selectVerifier(bearer, verifiers);
    if (verifier) {
      if (headerKey) throw new ApiError(400, "ambiguous_credential", AMBIGUOUS);
      return { kind: "registered-bearer", token: bearer, verifier };
    }
  }

  if (headerKey) return { kind: "key", value: headerKey, via: "x-api-key" };
  return { kind: "none" };
}
