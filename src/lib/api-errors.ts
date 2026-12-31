import { NextResponse } from "next/server";

import type { LabErrorCode } from "@/lib/lab-error-codes";
import { ServiceError, accessApiError, toApiError } from "@/lib/service-errors";

/**
 * The one shape in which the HTTP door `/api/v1` reports errors: a stable
 * `code` for programs and a `message` for people. No internals leak out —
 * no stack trace, no database error, no hint whether a foreign id exists.
 */

export type ApiErrorCode =
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "invalid_request"
  | "conflict"
  /** Key valid, but the PERSON behind it lost product access (contract code). */
  | "KEY_OWNER_NO_ACCESS"
  | "KEY_REVOKED"
  /** The creator of the key is no longer a member of the organisation. */
  | "PERSON_GONE"
  | "KEY_CHECK_UNAVAILABLE"
  /** Tool door (connection layer stage 6): an on-behalf token next to an `x-api-key`. */
  | "ambiguous_credential"
  /** On-behalf token: could not be checked (configuration, platform keys, person check). */
  | "token_check_unavailable"
  | "rate_limited"
  /** The request body is larger than the route accepts (`readJson`, default 1 MB). */
  | "payload_too_large"
  /** On-behalf token: the named person has no active membership any more. */
  | "person_gone"
  /** On-behalf token: the named person has no access to this Lab. */
  | "no_product_access"
  /** Machine key: the Lab is not released for the key's organisation in the Suite. */
  | "lab_not_released"
  | "release_check_unavailable"
  /** Machine credential: the key (or token mapping) lacks a scope the function needs. */
  | "insufficient_scope"
  /** A worker-triggered route called with anything but a WORKER key. */
  | "worker_only"
  /** Beyondles key: this server lacks PLATFORM_API_URL or PLATFORM_API_KEY. */
  | "not_configured"
  /** Beyondles key: the platform could not exchange it right now, or its token did not verify. */
  | "key_check_unavailable"
  /** Dev #496: `MCP_ENABLED=false` closed the MCP door and its describe route. */
  | "mcp_disabled"
  /** Dev #453: the key's creator left; it rests until an admin decides or the person returns. */
  | "key_frozen"
  /** Dev #453: a Beyondles key that goes on after its person left, but not for this Lab. */
  | "key_audience_ended"
  /** Dev #453: writes are closed for minutes while the organisation moves to the access lists. */
  | "maintenance"
  /** Dev #453: only a person in a signed-in session does this (contract code). */
  | "HUMAN_ONLY"
  /** Dev #453: the access of the caller could not be checked right now. */
  | "access_unavailable"
  | "internal_error"
  /** Only when the Lab chose it in src/lib/lab-error-codes.ts (LAB_CONTAINER_REQUIRED_CODE). */
  | "container_required"
  /** A Lab's own stable code (src/lib/lab-error-codes.ts, check 35k). */
  | LabErrorCode;

export interface ApiErrorBody {
  error: {
    code: ApiErrorCode;
    message: string;
    fields?: { path: string; message: string }[];
    /** Optional next step set by the Lab's service (`ServiceError` hint, docs/FRAME.md 7c). */
    hint?: string;
  };
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ApiErrorCode,
    message: string,
    readonly fields?: ApiErrorBody["error"]["fields"],
    /** Response headers the error must carry (`WWW-Authenticate`, `Retry-After`). */
    readonly headers: Readonly<Record<string, string>> = {},
    /** Already cleaned by `cleanHint` (service-errors.ts). */
    readonly hint?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export function apiErrorResponse(error: ApiError): NextResponse<ApiErrorBody> {
  return NextResponse.json<ApiErrorBody>(
    {
      error: {
        code: error.code,
        message: error.message,
        ...(error.fields ? { fields: error.fields } : {}),
        ...(error.hint ? { hint: error.hint } : {}),
      },
    },
    { status: error.status, headers: { ...error.headers, "Cache-Control": "no-store" } },
  );
}

/** Wrap every route body: unexpected errors become JSON, not an HTML page. */
export async function withErrorEnvelope(handler: () => Promise<Response>): Promise<Response> {
  try {
    return await handler();
  } catch (error) {
    if (error instanceof ApiError) return apiErrorResponse(error);
    if (error instanceof ServiceError) return apiErrorResponse(toApiError(error));
    const access = accessApiError(error);
    if (access) return apiErrorResponse(access);
    console.error("[api/v1] unexpected error:", error);
    return apiErrorResponse(new ApiError(500, "internal_error", "Unexpected error."));
  }
}

/** JSON answer, always `no-store`: tenant data belongs in no cache. */
export function apiJson<T>(data: T, status = 200): NextResponse<T> {
  return NextResponse.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

/** Largest JSON body `readJson` accepts unless the route names its own limit: 1 MB. */
export const DEFAULT_MAX_JSON_BYTES = 1024 * 1024;

function payloadTooLarge(maxBytes: number): ApiError {
  return new ApiError(413, "payload_too_large", `The body is larger than ${maxBytes} bytes.`);
}

/**
 * The request body as JSON, at most `maxBytes` (default 1 MB) long. A larger
 * body answers 413 `payload_too_large` BEFORE it is parsed: first by its
 * declared Content-Length, then by counting while reading (a body without a
 * length, or with a wrong one, stops at the limit). A route that needs more
 * passes its own limit.
 */
export async function readJson(request: Request, options: { maxBytes?: number } = {}): Promise<unknown> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_JSON_BYTES;
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) throw payloadTooLarge(maxBytes);

  const chunks: Uint8Array[] = [];
  let size = 0;
  if (request.body) {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw payloadTooLarge(maxBytes);
      }
      chunks.push(value);
    }
  }
  const text = new TextDecoder().decode(Buffer.concat(chunks));
  try {
    return JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new ApiError(400, "invalid_request", "The body is not valid JSON.");
  }
}

export function zodToApiError(error: { issues: { path: PropertyKey[]; message: string }[] }): ApiError {
  return new ApiError(
    400,
    "invalid_request",
    "Invalid input. See `fields`.",
    error.issues.map((issue) => ({
      path: issue.path.map(String).join("."),
      message: issue.message,
    })),
  );
}
