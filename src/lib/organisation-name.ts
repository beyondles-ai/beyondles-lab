/**
 * The organisation's name as people see it (docs/FRAME.md 7c, "Organisation
 * name"). Frame file.
 *
 * A mirror row created for a caller without a Suite session (an on-behalf
 * token, a bearer token whose check carried no name) stores the id as a
 * placeholder name. That id must never reach a person: not in a mail
 * sender, not on a public page. Read every shown organisation name through
 * `organisationNameOrNull` / `organisationLabel`; where no name is known the
 * caller shows a neutral text from the messages (`common.yourOrganisation`).
 * The real name is filled in on the next verified contact that carries it.
 *
 * Pure: no `server-only`, no database, usable in public pages and tests.
 */

export const ORGANISATION_NAME_MAX = 200;

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A usable name from a verified source, or `null`: trimmed, control
 * characters and runs of blanks folded, at most 200 characters; empty, an id
 * shape, or equal to one of `ids` (the organisation's id or slug) is no name.
 */
export function cleanOrganisationName(value: unknown, ids: readonly string[] = []): string | null {
  if (typeof value !== "string") return null;
  const name = value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, ORGANISATION_NAME_MAX)
    .trim();
  if (!name || UUID_SHAPE.test(name)) return null;
  if (ids.some((id) => id && id.toLowerCase() === name.toLowerCase())) return null;
  return name;
}

export interface OrganisationNameRow {
  id: string;
  slug?: string | null;
  name?: string | null;
}

/** Is the stored name only a placeholder (the id, an id shape, empty)? */
export function isPlaceholderOrganisationName(row: OrganisationNameRow): boolean {
  return cleanOrganisationName(row.name, [row.id]) === null;
}

/** The name to show, or `null` when only a placeholder is stored. */
export function organisationNameOrNull(row: OrganisationNameRow): string | null {
  return cleanOrganisationName(row.name, [row.id]);
}

/** The name to show, else the neutral text the caller passes (from the messages). */
export function organisationLabel(row: OrganisationNameRow, fallback: string): string {
  return organisationNameOrNull(row) ?? fallback;
}
