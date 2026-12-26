/**
 * The rows of the access tables in a tenant export (24i.4, 24k.9).
 *
 * An export holds the things its reader may have. A row about one of them can still name a thing
 * he may not: who uses it, whom it was shared with, where it lay before. Such a row would tell him
 * that the other thing exists, so it stays here.
 *
 * Pure. The export itself is the product's own.
 */
import { AS_SOURCE, LEFT_SLOT, isNobodyAsked } from "./consents";
import { parsePrincipal } from "./principals";
import type { AccessConsent, AccessRegistry } from "./types";

/** A row as SQL gives it, or as Prisma does. */
type Row = Readonly<Record<string, unknown>>;

const nameOf = (product: string, type: string, id: string): string => `${product}/${type}/${id}`;

function isPlain(value: unknown): value is Row {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date);
}

/**
 * The rows that may leave, in their order: of `access_entries`, `access_events`, `access_consents`,
 * `access_blocked`, `access_pending_entries` and `access_offboarding_items`, with the column names
 * of SQL or of Prisma.
 *
 * A row stays behind when the thing it is about is not among `exported`, or when it names one that
 * is not. A thing of another product, an agent and a capability are never among them, except in
 * the export of the product they belong to. The row that says nobody had to be asked (24k.5) is
 * no consent and never leaves.
 */
export function exportableAccessRows<T extends object>(
  registry: Pick<AccessRegistry, "productKey" | "types">,
  rows: readonly T[],
  exported: Iterable<{ type: string; id: string }>,
): T[] {
  const own = registry.productKey;
  const things = new Set<string>();
  for (const { type, id } of exported) things.add(nameOf(own, type, id));
  const leaves = (product: string, type: string, id: string): boolean => things.has(nameOf(product, type, id));

  /** Is every thing this value names exported? `parentType`: what a `parentId` in it points at. */
  const clean = (value: unknown, parentType: string | null): boolean => {
    if (typeof value === "string") {
      const named = parsePrincipal(value);
      if (named?.kind === "thing") return leaves(named.productKey as string, named.type as string, named.id as string);
      if (named?.kind === "cap") return leaves("horaizon", "capability", named.id as string);
      return true;
    }
    if (Array.isArray(value)) return value.every((one) => clean(one, parentType));
    if (!isPlain(value)) return true;
    const { type, id, product, kind, cap, parentId } = value;
    if (typeof type === "string" && typeof id === "string" && !leaves(typeof product === "string" ? product : own, type, id)) return false;
    // `via` of an event: an agent or a capability, by its bare id.
    if ((kind === "agent" || kind === "capability") && typeof id === "string" && !leaves("horaizon", kind, id)) return false;
    if (typeof cap === "string" && !leaves("horaizon", "capability", cap)) return false;
    if (typeof parentId === "string" && (parentType === null || !leaves(own, parentType, parentId))) return false;
    return Object.values(value).every((one) => clean(one, parentType));
  };

  const result: T[] = [];
  for (const row of rows) {
    const { id: _id, objectType, object_type, objectId, object_id, scope, ...rest } = row as Row;
    const type = objectType ?? object_type;
    const id = objectId ?? object_id;
    if (typeof type !== "string" || typeof id !== "string" || !leaves(own, type, id)) continue;
    if (isNobodyAsked(rest as unknown as Pick<AccessConsent, "origin">)) continue;
    const parentType = Object.prototype.hasOwnProperty.call(registry.types, type) ? (registry.types[type]?.parent?.type ?? null) : null;
    if (!clean(rest, parentType) || !clean(scope, parentType)) continue;
    if (isPlain(scope) && (AS_SOURCE in scope || LEFT_SLOT in scope)) {
      const { [AS_SOURCE]: _mark, [LEFT_SLOT]: _left, ...told } = scope;
      result.push({ ...row, scope: told });
    } else result.push(row);
  }
  return result;
}
