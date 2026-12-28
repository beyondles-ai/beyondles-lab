import { NextResponse, type NextRequest } from "next/server";

import { LAB_KEY } from "@/lib/lab";
import { checkReassignKey } from "@/lib/platform-reassign-auth";
import { ServiceError } from "@/lib/service-errors";
import { reassignOwner, UNCHANGED_REASSIGNED } from "@/server/services/platform-reassign";

/**
 * `POST /api/platform/reassign-owner` — the platform's offboarding call
 * (the Lab standard, the same shape in every Lab).
 *
 * When a person leaves an organisation, the platform cleans up its own tables
 * and then asks EVERY product to hand over what the person owns
 * (`src/server/services/platform-reassign.ts`).
 *
 * Only a product whose `access_model` at the platform is still `legacy` gets
 * this call. A product on the access lists gets the steps of
 * `/api/platform/offboarding/*` instead, with the same key, and never this one.
 *
 * Rules:
 *  - security boundary is `X-API-Key` against `PLATFORM_REASSIGN_KEY`, constant
 *    time; its OWN key, never the export key (this route changes ownership and
 *    revokes keys, a read key must not); unset key = `503
 *    REASSIGN_NOT_CONFIGURED`, wrong = `401 UNAUTHORIZED`
 *    (`src/lib/platform-reassign-auth.ts`);
 *  - body `{ organisationId, fromUserId, toUserId }`, all uuids, else
 *    `400 VALIDATION`;
 *  - the same person twice (any case) is a no-op: `200` with
 *    `{ reassigned: UNCHANGED_REASSIGNED, revokedApiKeys: 0, unchanged: true }`
 *    (the service's own names, every count 0; check 35r), after the key
 *    and uuid checks and WITHOUT calling the service, so a retry never fails
 *    and never moves data;
 *  - a Lab service may return `details` (a flat object of integers, e.g. how
 *    many of each thing moved); the route copies it to `data.details` only when
 *    every value is an integer, so no names or ids can leak through it;
 *  - an organisation this Lab never saw, and a second run, answer `200` with
 *    zeros (never `404`: the platform asks every product);
 *  - while the organisation moves to the access lists: `503 MAINTENANCE`, the
 *    platform asks again;
 *  - while the person still has a private outside account here (a sign-in, a
 *    mailbox nobody else uses): `409 PRIVATE_ACCOUNT_NOT_ERASED`, and nothing
 *    moved, also no key was revoked. Asking again helps only once the account is
 *    erased. The answer says neither which account nor how many;
 *  - `Cache-Control: no-store` on every answer.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Well-formed uuid and no more, as the export route.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fail(status: number, code: string, message: string): NextResponse {
  return NextResponse.json(
    { success: false, error: { code, message } },
    { status, headers: { "Cache-Control": "no-store" } },
  );
}

/** `details` only when it is a flat object of integers; else nothing. */
function integerDetails(value: unknown): Record<string, number> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0 || !entries.every(([, v]) => Number.isInteger(v))) return undefined;
  return Object.fromEntries(entries) as Record<string, number>;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const auth = checkReassignKey(request);
  if (!auth.ok) return fail(auth.status, auth.code, auth.message);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return fail(400, "VALIDATION", "A JSON body is required.");
  }
  const input = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const organisationId = text(input.organisationId);
  const fromUserId = text(input.fromUserId);
  const toUserId = text(input.toUserId);

  if (!UUID.test(organisationId) || !UUID.test(fromUserId) || !UUID.test(toUserId)) {
    return fail(400, "VALIDATION", "organisationId, fromUserId and toUserId must be uuids.");
  }
  if (fromUserId.toLowerCase() === toUserId.toLowerCase()) {
    return NextResponse.json(
      {
        success: true,
        data: {
          source: LAB_KEY,
          organisationId,
          reassigned: { ...UNCHANGED_REASSIGNED },
          revokedApiKeys: 0,
          unchanged: true,
        },
      },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  }

  try {
    const result = await reassignOwner(organisationId, fromUserId, toUserId);
    const details = integerDetails((result as { details?: unknown }).details);
    return NextResponse.json(
      {
        success: true,
        data: {
          source: LAB_KEY,
          organisationId,
          reassigned: result.reassigned,
          revokedApiKeys: result.revokedApiKeys,
          ...(details ? { details } : {}),
        },
      },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    if (error instanceof ServiceError && error.code === "maintenance") return fail(503, "MAINTENANCE", error.message);
    // By its name, as the deletion of a person knows it. What it says in detail stays here.
    if (error instanceof Error && error.name === "PrivateAccountError")
      return fail(
        409,
        "PRIVATE_ACCOUNT_NOT_ERASED",
        "The person still has a private outside account in this product. It is never handed over, so nothing was handed over. Erase it first.",
      );
    console.error("[platform/reassign-owner] failed:", error);
    return fail(500, "INTERNAL", "The hand-over failed.");
  }
}
