import "server-only";

import { blankUnexported, rowsOfExported } from "@/lib/access/export-rows";
import { omittedRows, scopeOfExported, type OmittedRows } from "@/lib/access/export-scope";
import { db } from "@/lib/db";
import { LAB_KEY } from "@/lib/lab";
import { omitAccessFields, whereAccess } from "@/lib/platform-client/core/access-list";
import { callerOfPerson, companyKeyCaller } from "@/lib/platform/access";

/**
 * The tenant export: every table, nothing paginated, and of the things that
 * have an access list exactly those of the ORGANISATION: what belongs to no
 * person, and what everybody in the organisation sees. An admin who exports
 * must not read a colleague's private note that way, so neither it nor any row
 * that says it exists leaves the Lab. When the platform names the person who
 * exports, what this one person sees by the lists is added (contract 24d.6).
 * `scope` in the answer says which of the two it is, and `omitted` how many
 * things stayed out (24x.22). An organisation this Lab never saw yields
 * `entities: {}`, not an error.
 *
 * TENANT_TABLES is the list the coverage test checks against the Prisma
 * schema: every model with an `organisationId` column must be here. A new
 * migration that adds a tenant table fails that test until the export
 * learns about it, or until `LEFT_OUT_OF_THE_EXPORT` says why it does not.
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

/**
 * Tenant tables that are NOT in the export, each with its reason. No row, no id
 * and no count of them leaves the Lab.
 */
export const LEFT_OUT_OF_THE_EXPORT: Readonly<Record<string, string>> = {
  brain_marks:
    "A work list for The Brain: its rows name things the person who exports may not know of, and they are gone after minutes.",
};

export interface TenantExport {
  source: string;
  organisationId: string;
  exportedAt: string;
  /** Whose things are in it. Private things of other people never are. */
  scope: "organisation" | "organisation-and-exporter";
  entities: Record<string, unknown[]>;
  /**
   * What is not in here, as one number for a table. No id, no name, nothing for
   * a single person. Left out when nothing is missing. A row of the access
   * tables follows its thing and is NOT counted: the number would tell with how
   * many people a private thing is shared.
   */
  omitted?: OmittedRows[];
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
  /** The admin who exports, as the platform named him (`X-Exported-By`). */
  exportedBy?: string;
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
    return { source: LAB_KEY, organisationId, exportedAt: new Date().toISOString(), scope: "organisation", entities: {} };
  }
  const storedId = organisation.id;

  // The access tables hold the id in lower case (a check of migration 0004).
  const ofLists = { where: { organisationId: storedId.toLowerCase() } };

  // Throws AccessUnavailableError when nobody can tell who exports: no smaller file that looks whole.
  const exporter = options.exportedBy === undefined ? null : await callerOfPerson(storedId, options.exportedBy);
  const callers = [
    companyKeyCaller({ id: "tenant-export", organisationId: storedId, scopes: [] }),
    ...(exporter === null ? [] : [exporter]),
  ];
  // Of the organisation itself, also in the trash: no person owns it. A section
  // without a list of its own belongs where its note belongs. The rows and their
  // totals come from one moment, else a note written in between would count as left out.
  const ofTheLab = { where: { organisationId: storedId } };
  const [notes, sections, allNotes, allSections] = await db.$transaction([
    db.note.findMany({
      where: {
        organisationId: storedId,
        OR: [{ ownerUserId: null }, ...callers.map((caller) => whereAccess(storedId, caller, "see"))],
      },
      orderBy: { createdAt: "asc" },
      omit: omitAccessFields.camel,
    }),
    db.noteSection.findMany({
      where: {
        organisationId: storedId,
        OR: [
          { ownerUserId: null, inherits: false },
          { inherits: true, note: { ownerUserId: null } },
          ...callers.map((caller) => whereAccess(storedId, caller, "see", { parent: { relation: "note", required: true } })),
        ],
      },
      orderBy: { createdAt: "asc" },
      omit: omitAccessFields.camel,
    }),
    db.note.count(ofTheLab),
    db.noteSection.count(ofTheLab),
  ], { isolationLevel: "RepeatableRead" });

  const [apiKeys, entries, events, consents, blocked, pending, offboarding, migration] = await Promise.all([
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
    // Its report names things and people one by one.
    db.accessMigration.findMany({ ...ofLists, omit: { report: true } }),
  ]);

  // The same set EXPORT_FILES reads from the finished export: rows and files never differ.
  const exported = scopeOfExported({ entities: { notes, note_sections: sections } });
  const withThing = <Row extends { objectType: string; objectId: string }>(rows: Row[]) =>
    rowsOfExported(exported.things, rows);

  const entities: Record<(typeof TENANT_TABLES)[number], unknown[]> = {
    organisations: [organisation],
    notes,
    // As in `note-sections.ts`: the id alone would tell of a note that is not exported.
    note_sections: sections.map((section) => blankUnexported(section, { noteId: { exported: exported.ids("note") } })),
    api_keys: apiKeys,
    access_entries: withThing(entries),
    access_events: withThing(events),
    access_consents: withThing(consents),
    access_blocked: withThing(blocked),
    access_pending_entries: withThing(pending),
    access_offboarding_items: withThing(offboarding),
    access_migration: migration,
  };

  const scope = exporter === null ? "organisation" : "organisation-and-exporter";
  const omitted = omittedRows([
    { table: "notes", rows: allNotes - notes.length, reason: "not-shared" },
    { table: "note_sections", rows: allSections - sections.length, reason: "not-shared" },
  ]);
  return { source: LAB_KEY, organisationId, exportedAt: new Date().toISOString(), scope, entities, ...omitted };
}
