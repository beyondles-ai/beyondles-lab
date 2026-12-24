import "server-only";

import { db } from "@/lib/db";
import { LAB_KEY } from "@/lib/lab";
import { omitAccessFields } from "@/lib/platform-client/core/access-list";

/**
 * The tenant export: ALL rows this Lab stores for one organisation, every
 * table, nothing filtered, nothing paginated. An organisation this Lab never
 * saw yields `entities: {}` — not an error.
 *
 * TENANT_TABLES is the list the coverage test checks against the Prisma
 * schema: every model with an `organisationId` column must be here. A new
 * migration that adds a tenant table fails that test until the export
 * learns about it.
 *
 * Who may see a thing travels as the rows of `access_entries`. The fields on
 * the thing that are derived from them (`omitAccessFields`) never leave the Lab:
 * a query that returns whole rows of a thing always carries that `omit`.
 */
export const TENANT_TABLES = [
  "organisations",
  "notes",
  "note_sections",
  "api_keys",
  "access_entries",
  "access_events",
  "access_consents",
  "access_blocked",
  "access_pending_entries",
  "access_offboarding_items",
  "access_migration",
] as const;

export interface TenantExport {
  source: string;
  organisationId: string;
  exportedAt: string;
  entities: Record<string, unknown[]>;
}

export interface ExportOptions {
  /**
   * True when the route delivers the Lab's files in the ZIP (EXPORT_FILES set,
   * caller accepts a ZIP). A row that points at a stored file names its
   * `files/<path>` only then; in a JSON-only answer it says the file is not
   * included (for example `file: { included: false }`), never a path to
   * nothing.
   */
  filesInArchive: boolean;
}

export async function exportOrganisation(
  organisationId: string,
  options: ExportOptions = { filesInArchive: false },
): Promise<TenantExport> {
  // The template stores no files, so its rows never point at one; a Lab with
  // files names `files/<path>` in a row only when options.filesInArchive.
  void options;
  // The platform compares ids case-insensitively; the stored id is the
  // token's spelling. Look up without case, echo the REQUESTED value.
  const organisation = await db.organisation.findFirst({
    where: { id: { equals: organisationId, mode: "insensitive" } },
  });
  if (!organisation) {
    return { source: LAB_KEY, organisationId, exportedAt: new Date().toISOString(), entities: {} };
  }
  const storedId = organisation.id;

  // The access tables hold the id in lower case (a check of migration 0004).
  const ofLists = { where: { organisationId: storedId.toLowerCase() } };

  const [notes, sections, apiKeys, entries, events, consents, blocked, pending, offboarding, migration] = await Promise.all([
    db.note.findMany({
      where: { organisationId: storedId },
      orderBy: { createdAt: "asc" },
      omit: omitAccessFields.camel,
    }),
    db.noteSection.findMany({
      where: { organisationId: storedId },
      orderBy: { createdAt: "asc" },
      omit: omitAccessFields.camel,
    }),
    // Keys are exported WITHOUT the hash: it is not the customer's data, it
    // is our lock.
    db.apiKey.findMany({
      where: { organisationId: storedId },
      orderBy: { createdAt: "asc" },
      select: { id: true, name: true, kind: true, createdByUserId: true, createdAt: true, lastUsedAt: true, revokedAt: true, frozenAt: true },
    }),
    db.accessEntry.findMany({ ...ofLists, orderBy: [{ objectType: "asc" }, { objectId: "asc" }, { principal: "asc" }] }),
    db.accessEvent.findMany({ ...ofLists, orderBy: { createdAt: "asc" } }),
    db.accessConsent.findMany({ ...ofLists, orderBy: { requestedAt: "asc" } }),
    db.accessBlocked.findMany({ ...ofLists, orderBy: { blockedAt: "asc" } }),
    db.accessPendingEntry.findMany({ ...ofLists, orderBy: { askedAt: "asc" } }),
    db.accessOffboardingItem.findMany({ ...ofLists, orderBy: { createdAt: "asc" } }),
    db.accessMigration.findMany(ofLists),
  ]);

  const entities: Record<(typeof TENANT_TABLES)[number], unknown[]> = {
    organisations: [organisation],
    notes,
    note_sections: sections,
    api_keys: apiKeys,
    access_entries: entries,
    access_events: events,
    access_consents: consents,
    access_blocked: blocked,
    access_pending_entries: pending,
    access_offboarding_items: offboarding,
    access_migration: migration,
  };

  return { source: LAB_KEY, organisationId, exportedAt: new Date().toISOString(), entities };
}
