import { ApiError } from "@/lib/api-errors";
import { API_KEY_PREFIX } from "@/lib/lab";
import { onBehalfBearer } from "@/lib/tool-door/obo-door";

/**
 * The one place that reads the caller's credential (docs/FRAME.md 7c, check 35a).
 *
 * - `x-api-key: <key>` is a key (this Lab's own key or a Beyondles key).
 * - `Authorization: Bearer <key>` is a key too, but only when the value starts
 *   with this Lab's `API_KEY_PREFIX`. The prefix alone decides, so no token is
 *   ever handed to two verifiers.
 * - Any other Bearer value stays on the on-behalf path. Suite session tokens and
 *   other Bearer kinds are not opened here.
 * - Two different credentials at once answer 400 `ambiguous_credential`.
 */
export type Credential =
  | { kind: "key"; value: string; via: "x-api-key" | "bearer" }
  | { kind: "on-behalf"; token: string }
  | { kind: "none" };

const AMBIGUOUS = "Send either an on-behalf token or an x-api-key, never both.";

function bearerValue(request: Request): string | null {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.get("authorization") ?? "");
  return match?.[1] ?? null;
}

export function readCredential(request: Request): Credential {
  const headerKey = request.headers.get("x-api-key")?.trim() ?? "";
  const bearer = bearerValue(request);

  if (bearer && bearer.startsWith(API_KEY_PREFIX)) {
    if (headerKey && headerKey !== bearer) throw new ApiError(400, "ambiguous_credential", AMBIGUOUS);
    return { kind: "key", value: bearer, via: "bearer" };
  }

  const onBehalf = onBehalfBearer(request);
  if (onBehalf && "ambiguous" in onBehalf) throw new ApiError(400, "ambiguous_credential", AMBIGUOUS);
  if (onBehalf) return { kind: "on-behalf", token: onBehalf.token };

  if (headerKey) return { kind: "key", value: headerKey, via: "x-api-key" };
  return { kind: "none" };
}
