import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";

import { AccessUnavailableError } from "@/lib/platform-client/core/access-list";
import { checkExportKey } from "@/lib/platform-export-auth";
import { safeZipPath, zipStream, type ZipEntry } from "@/lib/zip-stream";
import { exportOrganisation, type TenantExport } from "@/server/services/platform-export";
import { EXPORT_FILES, type ExportFile } from "@/server/services/platform-export-files";

/**
 * `GET /api/platform/export?organisationId=<uuid>` — the tenant export for
 * the Beyondles platform (one zip per customer, fanned out to every Lab).
 *
 * Rules (docs/FRAME.md 6, "Every Lab implements the export endpoint"):
 *  - security boundary is `X-API-Key` against `PLATFORM_EXPORT_KEY`, constant
 *    time; unset key = `503 EXPORT_NOT_CONFIGURED`, never open;
 *  - `organisationId` validated as a well-formed uuid and no more;
 *  - the requested `organisationId` is echoed back unchanged;
 *  - an organisation this Lab never saw is NOT an error: `200` + `entities: {}`;
 *  - `X-Exported-By` names the admin who exports; it counts only with the key.
 *    What this person sees by the lists is added. Missing, malformed or no
 *    member: the organisation's things only. Nobody can tell: `503`;
 *  - `Cache-Control: no-store` on EVERY answer, errors included;
 *  - answer within 120 s.
 *  - files (docs/FRAME.md 7c, item 4): when the Lab sets EXPORT_FILES the
 *    answer is a streamed ZIP unless the caller asks for JSON only
 *    (`wantsJsonOnly`); without EXPORT_FILES it is always JSON. The platform
 *    sends `Accept: application/json, application/zip` and tells the two by
 *    `Content-Type`; the ZIP carries `X-Organisation-Id`, which the platform
 *    compares. Layout: `export.json` first, files under `files/`,
 *    `incomplete.json` last (`{ incomplete: [paths] }` for unsafe paths and
 *    failed reads).
 *  - a cut-off file never looks valid: a file up to SPOOL_LIMIT is read
 *    completely before its entry starts, so a read that fails half way
 *    leaves no entry and is named in incomplete.json; a larger file is
 *    streamed, and a failure in it aborts the whole answer, so the collector
 *    sees a failed download. At most one spool is in memory at a time.
 *  - a JSON-only answer of a Lab with files says `files.included: false`, and
 *    `exportOrganisation` learns `filesInArchive: false` so the Lab's rows do
 *    not point at files that are not delivered.
 */
export const dynamic = "force-dynamic";

// Well-formed uuid and NO MORE: zod's `.uuid()` also pins version and variant
// digits, which the contract says not to do (sign-in accepts any 8-4-4-4-12).
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Files up to this size are read completely before their entry starts. */
const SPOOL_LIMIT = 16 * 1024 * 1024;
const NOT_INCLUDED = "Files are delivered only in the ZIP answer (Accept: application/zip); none are included here.";

const querySchema = z.object({ organisationId: z.string().regex(UUID) });

function fail(status: number, code: string, message: string) {
  return NextResponse.json(
    { success: false, error: { code, message } },
    { status, headers: { "Cache-Control": "no-store" } },
  );
}

export async function GET(request: NextRequest): Promise<Response> {
  const auth = checkExportKey(request);
  if (!auth.ok) return fail(auth.status, auth.code, auth.message);

  const parsed = querySchema.safeParse({
    organisationId: request.nextUrl.searchParams.get("organisationId") ?? "",
  });
  if (!parsed.success) return fail(400, "VALIDATION", "organisationId (uuid) missing or invalid.");

  try {
    const zip = EXPORT_FILES !== null && !wantsJsonOnly(request.headers.get("accept"));
    const by = request.headers.get("x-exported-by")?.trim() ?? "";
    const exportedBy = UUID.test(by) ? by.toLowerCase() : undefined;
    const data = await exportOrganisation(parsed.data.organisationId, { filesInArchive: zip, exportedBy });
    if (EXPORT_FILES && zip) {
      // The files are looked up and compared in the one spelling the database holds; only the echo keeps the request's.
      const stored = parsed.data.organisationId.toLowerCase();
      return new Response(zipStream(zipEntries(data, EXPORT_FILES(stored, data), stored)), {
        headers: {
          "Content-Type": "application/zip",
          "Content-Disposition": 'attachment; filename="export.zip"',
          "Cache-Control": "no-store",
          "X-Organisation-Id": parsed.data.organisationId,
        },
      });
    }
    const files = EXPORT_FILES ? { files: { included: false, reason: NOT_INCLUDED } } : {};
    return NextResponse.json({ success: true, data, ...files }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof AccessUnavailableError) return fail(503, "ACCESS_UNAVAILABLE", "Who exports cannot be checked right now.");
    console.error("[platform/export] export failed:", error);
    return fail(500, "INTERNAL", "Export failed.");
  }
}

/**
 * True only when the caller explicitly accepts JSON and nothing a ZIP could
 * be: `application/json` named, and no `application/zip`, `application/*`
 * or any-type wildcard with a quality above 0. No header = not JSON only.
 */
function wantsJsonOnly(accept: string | null): boolean {
  const types = (accept ?? "")
    .split(",")
    .map((part) => {
      const [type = "", ...params] = part.trim().toLowerCase().split(";");
      const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
      return { type: type.trim(), q: q ? Number(q.slice(2)) : 1 };
    })
    .filter((t) => t.type !== "" && !(t.q <= 0));
  const names = types.map((t) => t.type);
  if (!names.includes("application/json")) return false;
  return !names.some((t) => t === "application/zip" || t === "application/*" || t === "*/*");
}

async function* readFile(file: ExportFile): AsyncIterable<Uint8Array> {
  const out = file.read();
  if (out instanceof Promise) yield await out;
  else yield* out;
}

function concat(parts: Uint8Array[], size: number): Uint8Array {
  if (parts.length === 1 && parts[0]) return parts[0];
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

async function* zipEntries(
  data: TenantExport,
  files: AsyncIterable<ExportFile>,
  organisationId: string,
): AsyncIterable<ZipEntry> {
  const encoder = new TextEncoder();
  yield { name: "export.json", data: encoder.encode(JSON.stringify({ success: true, data })) };
  const incomplete: string[] = [];
  for await (const file of files) {
    // Defence in depth for check 35b: a file of another organisation never
    // enters the archive, and its path is not echoed in incomplete.json.
    if (file.organisationId !== organisationId) {
      console.error("[platform/export] dropped a file of another organisation");
      continue;
    }
    const path = safeZipPath(file.path);
    if (!path) {
      incomplete.push(file.path);
      continue;
    }
    // Spool the file before its entry starts: a read that fails within the
    // limit leaves no entry at all, only a line in incomplete.json.
    const iterator = readFile(file)[Symbol.asyncIterator]();
    const spooled: Uint8Array[] = [];
    let size = 0;
    let more = false;
    try {
      for (;;) {
        const next = await iterator.next();
        if (next.done) break;
        spooled.push(next.value);
        size += next.value.length;
        if (size > SPOOL_LIMIT) {
          more = true;
          break;
        }
      }
    } catch (error) {
      console.error("[platform/export] file failed:", error);
      incomplete.push(file.path);
      continue;
    }
    if (!more) {
      yield { name: `files/${path}`, data: concat(spooled, size) };
      continue;
    }
    // Too large to hold: stream it. A failure from here on errors the whole
    // archive (zipStream), so the download fails instead of looking valid.
    async function* rest(): AsyncIterable<Uint8Array> {
      yield* spooled.splice(0);
      for (;;) {
        const next = await iterator.next();
        if (next.done) return;
        yield next.value;
      }
    }
    yield { name: `files/${path}`, data: rest() };
  }
  yield { name: "incomplete.json", data: encoder.encode(JSON.stringify({ incomplete })) };
}
