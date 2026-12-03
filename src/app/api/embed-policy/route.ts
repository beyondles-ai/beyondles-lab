import { NextResponse } from "next/server";

import { framePolicy } from "@/lib/embed-framing";
import { embedPolicyFor } from "@/lib/embed-policy";
import { embedEntryFor } from "@/lib/public-paths-rules";
import { LAB_PUBLIC_PATHS } from "@/lib/public-paths";

/**
 * `GET /api/embed-policy?path=/embed/<id>` (frame, round 6): the framing
 * policy of one embed page, for the middleware (src/middleware.ts), which
 * cannot read the database at the edge.
 *
 *  - Only a path of a Lab entry with `embed: true` is answered; any other path
 *    is 404, so no signed-in page ever gets a framing policy from here.
 *  - The answer is `{ frameAncestors, locale }` after the frame's validation
 *    (src/lib/embed-framing.ts): plain origins only, never a wildcard. An
 *    unknown object answers an empty list (the middleware then sends `'self'`).
 *  - Public: the same origins are visible in the page's own header anyway.
 *    A failure of the Lab's lookup is 503 and never cached by the middleware.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const HEADERS = { "Cache-Control": "no-store" } as const;

export async function GET(request: Request): Promise<Response> {
  const path = new URL(request.url).searchParams.get("path") ?? "";
  if (!path.startsWith("/") || path.length > 512 || /\/\/|\/\.|[?#\\]/.test(path) || !embedEntryFor(path, "GET", LAB_PUBLIC_PATHS)) {
    return NextResponse.json({ error: "not_found" }, { status: 404, headers: HEADERS });
  }
  try {
    return NextResponse.json(framePolicy(await embedPolicyFor(path)), { headers: HEADERS });
  } catch (error) {
    console.error("[embed-policy] lookup failed:", error instanceof Error ? error.name : typeof error);
    return NextResponse.json({ error: "unavailable" }, { status: 503, headers: HEADERS });
  }
}
