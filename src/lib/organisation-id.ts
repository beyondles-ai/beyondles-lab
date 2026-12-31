/**
 * The ONE spelling of an organisation's id inside a Lab: lower case. Frame file.
 *
 * The access lists compare it exactly, in their tables, in the derived keys and in
 * every filter. So it is brought into this spelling once, where it comes in: with
 * the Suite session (`src/lib/auth.ts`) and with a bearer token
 * (`src/lib/api-auth.ts`). An on-behalf token in capitals is refused by the shared
 * verifier, and a key takes the id of its own row. Migration
 * `organisation_id_lower` keeps every other spelling out of `organisations`, and
 * with it out of each table that points there.
 *
 * Pure: no `server-only`, no database.
 */
const UUID_SHAPE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** `null` = this is no id of an organisation: refuse, never take a default. */
export function organisationIdOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const id = value.trim().toLowerCase();
  return UUID_SHAPE.test(id) ? id : null;
}
