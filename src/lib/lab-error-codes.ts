/**
 * Lab-owned stable error codes (docs/FRAME.md 7c, check 35k).
 *
 * The one place where a Lab adds its own stable error code that its programs
 * and screens already read, for example `owner_required: 409`. A service
 * throws `new ServiceError("owner_required", "…")`; every door (HTTP body,
 * server action, tool text) carries the code unchanged with this status.
 *
 * Rules (check 35k): no imports; literal entries `snake_case_name: status`;
 * the status is 400, 403, 409, 422 or 503 (401, 404, 429 and the other 5xx
 * belong to the frame: not found stays neutral; 503 is for a feature this
 * server is not configured for); a frame code is never listed again; the
 * frame's own code wins over an entry of the same name.
 */
export type LabErrorStatus = 400 | 403 | 409 | 422 | 503;

export const LAB_ERROR_CODES = {
  /** Summarising a note asks the platform's AI door, and this server has none. */
  ai_not_configured: 503,
  /** The AI door is busy, away, or the package is used up. The door's own words go to nobody. */
  ai_unavailable: 503,
} satisfies Record<string, LabErrorStatus>;

export type LabErrorCode = keyof typeof LAB_ERROR_CODES & string;

/**
 * The HTTP code of the frame's `container_required` (always status 400):
 * "invalid_request" (the frame default) or "container_required" for a Lab
 * whose programs already read that code. A literal, nothing else (check 35k).
 */
export const LAB_CONTAINER_REQUIRED_CODE: "invalid_request" | "container_required" = "invalid_request";
