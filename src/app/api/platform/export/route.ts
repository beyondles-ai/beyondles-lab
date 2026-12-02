import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";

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
 *  - `Cache-Control: no-store` on EVERY answer, errors included;
 *  - answer within 120 s.
 *  - files (docs/FRAME.md 7c, item 4): only when the Lab sets EXPORT_FILES AND
 *    the caller sends `Accept: application/zip`, the answer is a streamed
 *    ZIP: `export.json` first, files under `files/`, `incomplete.json` last
 *    (`{ incomplete: [paths] }` for unsafe paths and failed reads).
 */
export const dynamic = "force-dynamic";

// Well-formed uuid and NO MORE: zod's `.uuid()` also pins version and variant
// digits, which the contract says not to do (sign-in accepts any 8-4-4-4-12).
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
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

  const wantsZip = (request.headers.get("accept") ?? "").toLowerCase().includes("application/zip");
  try {
    const data = await exportOrganisation(parsed.data.organisationId);
    if (wantsZip && EXPORT_FILES) {
      const files = EXPORT_FILES(parsed.data.organisationId);
      return new Response(zipStream(zipEntries(data, files, parsed.data.organisationId)), {
        headers: {
          "Content-Type": "application/zip",
          "Content-Disposition": 'attachment; filename="export.zip"',
          "Cache-Control": "no-store",
        },
      });
    }
    return NextResponse.json({ success: true, data }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("[platform/export] export failed:", error);
    return fail(500, "INTERNAL", "Export failed.");
  }
}

async function* readFile(file: ExportFile): AsyncIterable<Uint8Array> {
  const out = file.read();
  if (out instanceof Promise) yield await out;
  else yield* out;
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
    // Pull the first chunk before the entry starts, so a file that fails at
    // once is listed without an empty entry.
    const iterator = readFile(file)[Symbol.asyncIterator]();
    let first: IteratorResult<Uint8Array>;
    try {
      first = await iterator.next();
    } catch (error) {
      console.error("[platform/export] file failed:", error);
      incomplete.push(file.path);
      continue;
    }
    let failed = false;
    async function* rest(): AsyncIterable<Uint8Array> {
      if (first.done) return;
      yield first.value;
      try {
        for (;;) {
          const next = await iterator.next();
          if (next.done) return;
          yield next.value;
        }
      } catch (error) {
        console.error("[platform/export] file failed mid-stream:", error);
        failed = true;
      }
    }
    yield { name: `files/${path}`, data: rest() };
    if (failed) incomplete.push(file.path);
  }
  yield { name: "incomplete.json", data: encoder.encode(JSON.stringify({ incomplete })) };
}
