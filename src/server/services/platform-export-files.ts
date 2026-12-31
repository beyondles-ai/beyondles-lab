import "server-only";

import type { TenantExport } from "@/server/services/platform-export";

/**
 * Lab-owned files of the tenant export (docs/FRAME.md 7c, check 35b).
 *
 * A Lab that stores files (uploads, generated documents) sets EXPORT_FILES to
 * an async generator that yields every file of ONE organisation. The frame
 * route then answers `Accept: application/zip` with a streamed archive:
 * `export.json` first, the files under `files/`, and `incomplete.json` last
 * listing every file that could not be read. `null` (the default) keeps the
 * plain JSON answer.
 *
 * The route hands in the organisation's id in lower case, as every table holds it.
 *
 * Rules (check 35b): export EXPORT_FILES; when set, the code filters by
 * `organisationId` in the `where` of every query (no `not`, `OR` or raw SQL);
 * every yielded file names its `organisationId` and the route drops any file
 * of another organisation; it reads through the Lab's own storage service, never
 * `fs` or `fetch` directly in this file. A file of a thing with an access list
 * is yielded only when that thing is in the export. `scopeOfExported`
 * (`src/lib/access/export-scope.ts`) reads the one set for rows and files from
 * the finished export; a file whose row is gone or names nothing stays out. Example:
 *
 *   export const EXPORT_FILES: ExportFiles = async function* (organisationId, exported) {
 *     const scope = scopeOfExported(exported);
 *     const rows = await db.upload.findMany({ where: { organisationId } });
 *     for (const row of rows)
 *       if (scope.has("note", row.noteId))
 *         yield { organisationId: row.organisationId, path: row.fileName, read: () => storage.read(row.key) };
 *   };
 */
export interface ExportFile {
  /** The organisation the file belongs to; the route drops every file of another one. */
  organisationId: string;
  /** Relative path inside `files/`; unsafe paths are listed as incomplete. */
  path: string;
  read: () => AsyncIterable<Uint8Array> | Promise<Uint8Array>;
}

export type ExportFiles = ((organisationId: string, exported: TenantExport) => AsyncIterable<ExportFile>) | null;

export const EXPORT_FILES: ExportFiles = null;
