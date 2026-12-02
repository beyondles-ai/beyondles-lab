/**
 * Lab-owned stable error codes (docs/FRAME.md 7c, check 35k).
 *
 * The one place where a Lab adds its own stable error code that its programs
 * and screens already read, for example `owner_required: 409`. A service
 * throws `new ServiceError("owner_required", "…")`; every door (HTTP body,
 * server action, tool text) carries the code unchanged with this status.
 *
 * Rules (check 35k): no imports; literal entries `snake_case_name: status`;
 * the status is 400, 403, 409 or 422 (401, 404, 429 and 5xx belong to the
 * frame: not found stays neutral); a frame code is never listed again; the
 * frame's own code wins over an entry of the same name.
 */
export type LabErrorStatus = 400 | 403 | 409 | 422;

export const LAB_ERROR_CODES = {} satisfies Record<string, LabErrorStatus>;

export type LabErrorCode = keyof typeof LAB_ERROR_CODES & string;
