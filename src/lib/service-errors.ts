import { ApiError, type ApiErrorCode } from "@/lib/api-errors";
import { AccessRefusedError, AccessUnavailableError } from "@/lib/platform-client/core/access-list";
import { LAB_CONTAINER_REQUIRED_CODE, LAB_ERROR_CODES, type LabErrorCode } from "@/lib/lab-error-codes";

/**
 * The ONE error mapping of the Lab. A service throws a `ServiceError` with a
 * stable code; each door maps it here and nowhere else:
 *
 *   service  -> ServiceError(code, message)
 *   route    -> toApiError        -> `{ error: { code, message } }` + HTTP status
 *   action   -> actionErrorCode   -> `?error=<code>` (the screen shows its own text)
 *   tool     -> toToolResult      -> MCP result `isError`, text `<code> (HTTP <status>): <message>`
 *               toolErrorFromHttp  the same text from an `/api/v1` answer (the default wiring)
 *
 * Messages are English and say what to do; they never reveal whether a
 * foreign id exists ("not found" and "belongs to somebody else" are equal):
 * `not_found` always answers `Not found.`, whatever the service wrote.
 *
 * Extension point (docs/FRAME.md 7c): a service may add a `hint` (what the
 * caller can do next). It is set by the Lab's own code only, never echoed from
 * the caller, capped at 300 characters and stripped of control characters; the
 * HTTP body carries it as `error.hint`, the tool text as ` Hint: <hint>`.
 *
 * Extension point (docs/FRAME.md 7c, check 35k): a Lab's own stable codes live
 * in `src/lib/lab-error-codes.ts`; they keep their code and status on every
 * door. A frame code always wins over a Lab entry of the same name.
 */

/** The neutral not-found text every door uses. */
export const NOT_FOUND_MESSAGE = "Not found.";

/** A hint as it may leave the Lab: no control characters, at most 300 characters. */
export function cleanHint(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 300).trim();
  return cleaned || undefined;
}

export type FrameServiceErrorCode =
  | "not_found"
  | "forbidden"
  | "invalid_request"
  | "conflict"
  | "container_required"
  /** Writes are closed while the organisation moves to the access lists (src/lib/access/maintenance.ts). */
  | "maintenance";

export type ServiceErrorCode = FrameServiceErrorCode | LabErrorCode;

const FRAME_ERROR_STATUS: Record<FrameServiceErrorCode, number> = {
  not_found: 404,
  forbidden: 403,
  invalid_request: 400,
  conflict: 409,
  container_required: 400,
  maintenance: 503,
};

/** Lab codes first, frame codes last: a Lab entry never changes a frame code. */
export const SERVICE_ERROR_STATUS: Record<ServiceErrorCode, number> = {
  ...(LAB_ERROR_CODES as Record<string, number>),
  ...FRAME_ERROR_STATUS,
} as Record<ServiceErrorCode, number>;

export class ServiceError extends Error {
  constructor(
    readonly code: ServiceErrorCode,
    message: string,
    readonly fields?: { path: string; message: string }[],
    hint?: string,
  ) {
    super(message);
    this.name = "ServiceError";
    this.hint = cleanHint(hint);
  }

  readonly hint?: string;
}

export function toApiError(error: ServiceError): ApiError {
  const code: ApiErrorCode =
    error.code === "container_required"
      ? (LAB_CONTAINER_REQUIRED_CODE ?? "invalid_request")
      : (error.code as ApiErrorCode);
  return new ApiError(
    SERVICE_ERROR_STATUS[error.code],
    code,
    error.code === "not_found" ? NOT_FOUND_MESSAGE : error.message,
    error.fields,
    {},
    error.hint,
  );
}

/**
 * The two errors of the access lists (Dev #453), on every door: a clear no is
 * 403, "we could not ask" is 503. Neither carries its reason outside. `null` =
 * another error.
 */
export function accessApiError(error: unknown): ApiError | null {
  if (error instanceof AccessUnavailableError) {
    return new ApiError(503, "access_unavailable", "Access could not be checked right now. Try again in a moment.");
  }
  if (!(error instanceof AccessRefusedError)) return null;
  if (error.code === "FORBIDDEN") return new ApiError(403, "forbidden", "Your access does not allow this.");
  if (error.code === "HUMAN_ONLY") {
    return new ApiError(403, "HUMAN_ONLY", "Only a signed-in person does this, in the pages of this Lab.");
  }
  return new ApiError(403, error.code, "This credential has no access any more.");
}

/** The code the screen turns into its own text (`<namespace>.errors.<code>`); unknown errors are `internal_error`. */
export function actionErrorCode(error: unknown): string {
  // Every clear no reads the same on the screen.
  if (error instanceof AccessRefusedError) return "forbidden";
  if (error instanceof AccessUnavailableError) return "access_unavailable";
  if (error instanceof ServiceError) return error.code;
  if (error instanceof ApiError) return error.code;
  return "internal_error";
}

/** A type alias, not an interface: the MCP SDK's result type needs the implicit index signature. */
export type ToolErrorResult = {
  isError: true;
  content: { type: "text"; text: string }[];
};

export function toolErrorText(
  status: number,
  code: string,
  message: string,
  fields?: { path: string; message: string }[],
  hint?: string,
): string {
  let text = `${code} (HTTP ${status}): ${message}`;
  if (fields && fields.length > 0) {
    text += ` Fields: ${fields.map((f) => `${f.path}: ${f.message}`).join("; ")}`;
  }
  const clean = cleanHint(hint);
  return clean ? `${text} Hint: ${clean}` : text;
}

function fieldList(value: unknown): { path: string; message: string }[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter(
    (f): f is { path: string; message: string } =>
      typeof f?.path === "string" && typeof f?.message === "string",
  );
}

function toolError(text: string): ToolErrorResult {
  return { isError: true, content: [{ type: "text", text }] };
}

/** For a tool that calls a service directly (allowed wiring, docs/FRAME.md 5): same text as over HTTP. */
export function toToolResult(error: unknown): ToolErrorResult {
  if (error instanceof ServiceError) {
    const api = toApiError(error);
    return toolError(toolErrorText(api.status, api.code, api.message, api.fields, api.hint));
  }
  const api = error instanceof ApiError ? error : accessApiError(error);
  if (api) return toolError(toolErrorText(api.status, api.code, api.message, api.fields, api.hint));
  return toolError(toolErrorText(500, "internal_error", "Unexpected error."));
}

type ErrorEnvelope = {
  error?: { code?: unknown; message?: unknown; fields?: unknown; hint?: unknown };
};

/**
 * The `{ error: { code, message, fields } }` envelope of an answer body, or
 * `null` when the body is no JSON (a proxy page, an empty answer): the caller
 * then reports the raw body as `http_error`.
 */
function parseErrorEnvelope(body: string): ErrorEnvelope | null {
  if (!body.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(body);
    return parsed && typeof parsed === "object" ? (parsed as ErrorEnvelope) : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

/** The default wiring: the tool called `/api/v1` and got an error answer. */
export function toolErrorFromHttp(
  status: number,
  body: string,
): ToolErrorResult {
  const parsed = parseErrorEnvelope(body);
  if (
    typeof parsed?.error?.code === "string" &&
    typeof parsed.error.message === "string"
  ) {
    return toolError(
      toolErrorText(
        status,
        parsed.error.code,
        parsed.error.message,
        fieldList(parsed.error.fields),
        cleanHint(parsed.error.hint),
      ),
    );
  }
  const short = body.length > 500 ? `${body.slice(0, 500)}…` : body;
  return toolError(
    toolErrorText(status, "http_error", short || "No answer body."),
  );
}
