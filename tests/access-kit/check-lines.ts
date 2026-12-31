/**
 * `check-lines`: a product keeps ids of things of this one, and reaches them by a line on their list, as
 * AuditLab the requests it made in SignatureLab. Neither side alone sees whether the move wrote that line.
 * So the other product writes down what it holds, and this command compares. It only reads.
 */
import { existsSync, readFileSync } from "node:fs";

import { MigrationError, type MigrationConfig } from "./migrate";
import { columnsOf, quoted, typeOf, type AccessThing, type SqlExecutor } from "./rule";

/** "`principal` stands on the list of this thing." */
export interface Line {
  type: string;
  id: string;
  principal: string;
}
/** One organisation, the product that wrote the file, and the product whose things it names. No name, no title. */
export interface LinesFile {
  schemaVersion: 1;
  product: string;
  usedProduct: string;
  organisationId: string;
  lines: Line[];
}
export interface CheckLinesResult {
  product: string;
  /** Every line once. */
  checked: number;
  /** The thing is there, but this principal is not on its list. */
  missing: Line[];
  /** Not in this organisation. One answer for "not there" and "of another organisation". */
  unknown: Array<Pick<Line, "type" | "id">>;
  /** A final run has passed, so no later run changes the answer. */
  settled: boolean;
}
type Config = Pick<MigrationConfig, "rule" | "registry" | "transaction">;

const wrong = (what: string) => new MigrationError("LINES_WRONG", `${what} Nothing was compared.`);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const only = (value: Record<string, unknown>, names: readonly string[]) => Object.keys(value).every((name) => names.includes(name));
const isText = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max && !value.includes("\u0000");
const keyOf = (...parts: string[]) => JSON.stringify(parts);

function readLines({ rule, registry }: Config, path: string, organisationId: string): LinesFile {
  if (!existsSync(path)) throw new MigrationError("NO_LINES_FILE", "There is no such file.");
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw wrong("This is no JSON.");
  }
  if (!isRecord(value) || !only(value, ["schemaVersion", "product", "usedProduct", "organisationId", "lines"])) throw wrong("This is no file of lines.");
  const { schemaVersion, product, lines } = value;
  if (schemaVersion !== 1 || !isText(product, 40) || !Array.isArray(lines)) throw wrong("This is no file of lines of version 1.");
  if (value.organisationId !== organisationId || value.usedProduct !== registry.productKey) throw wrong("This file belongs to another organisation or product.");
  if (product === registry.productKey) throw wrong("A product does not check its own lines this way: its move compares them.");
  for (const [at, line] of lines.entries()) {
    const principal = isRecord(line) ? rule.parsePrincipal(line.principal) : null;
    const whole =
      isRecord(line) && only(line, ["type", "id", "principal"]) && isText(line.type, 40) && isText(line.id, 128) &&
      principal !== null && (principal.organisationId === null || principal.organisationId === organisationId);
    // The place only: what stands there may be anything.
    if (!whole) throw wrong(`Wrong in line ${at + 1}.`);
  }
  return value as unknown as LinesFile;
}

export async function checkLines(config: Config, organisationId: string, path: string): Promise<CheckLinesResult> {
  const { product, lines } = readLines(config, path, organisationId);
  const all = [...new Map(lines.map((line) => [keyOf(line.type, line.id, line.principal), line])).values()];
  return config.transaction(organisationId)(async (tx) => {
    await tx.query("SET TRANSACTION READ ONLY", []);
    const listed = new Map<string, ReadonlySet<string>>();
    for (const type of new Set(all.map((line) => line.type))) {
      if (!Object.prototype.hasOwnProperty.call(config.registry.types, type)) continue;
      const ids = [...new Set(all.filter((line) => line.type === type).map(({ id }) => id))];
      for (const [id, principals] of await listsOf(config, tx, organisationId, type, ids)) listed.set(keyOf(type, id), principals);
    }
    const missing = all.filter(({ type, id, principal }) => listed.get(keyOf(type, id))?.has(principal) === false);
    const gone = all.filter(({ type, id }) => !listed.has(keyOf(type, id)));
    const unknown = [...new Map(gone.map(({ type, id }) => [keyOf(type, id), { type, id }])).values()];
    const [move] = await tx.query<{ settled: boolean }>(
      "SELECT completed_at IS NOT NULL OR report -> 'held' IS NOT NULL AS settled FROM access_migration WHERE organisation_id = $1",
      [organisationId],
    );
    // No row at all: an organisation that came after the switch of this product.
    return { product, checked: all.length, missing, unknown, settled: move?.settled !== false };
  });
}

/** Who stands on each of these things: its entries, its owner or place, and those of its container where it inherits. */
async function listsOf(
  config: Config,
  tx: SqlExecutor,
  organisationId: string,
  type: string,
  ids: readonly string[],
): Promise<Map<string, ReadonlySet<string>>> {
  const things = await load(config, tx, organisationId, type, ids);
  const above = typeOf(config.registry, type).parent;
  const parentIds = [...things.values()].flatMap(({ thing }) => (thing.parentId === null ? [] : [thing.parentId]));
  const parents = above === undefined || parentIds.length === 0 ? new Map<string, Listed>() : await load(config, tx, organisationId, above.type, parentIds);
  const lists = new Map<string, ReadonlySet<string>>();
  for (const [id, { thing, principals }] of things) {
    const parent = thing.parentId === null ? null : parents.get(thing.parentId);
    // Without its parent, or inside something of another organisation, nobody has a level on it.
    if (parent === undefined) continue;
    lists.set(id, new Set([...principals, ...(thing.inherits && parent !== null ? parent.principals : [])]));
  }
  return lists;
}

interface Listed {
  thing: AccessThing;
  principals: string[];
}

async function load({ rule, registry }: Config, tx: SqlExecutor, organisationId: string, type: string, ids: readonly string[]): Promise<Map<string, Listed>> {
  const declared = typeOf(registry, type);
  const { id: key, organisationId: org } = declared.columns;
  const wanted = [...new Set(ids)];
  const rows = await tx.query(
    `SELECT ${columnsOf(declared).map(quoted).join(", ")} FROM ${quoted(declared.table)} WHERE ${quoted(key)}::text = ANY($1::text[])${org === null ? "" : ` AND ${quoted(org)} = $2`}`,
    org === null ? [wanted] : [wanted, organisationId],
  );
  // From the entries and not from the keys: those leave the list out while a thing is at rest.
  const entries = await tx.query<{ id: string; principal: string }>(
    "SELECT object_id AS id, principal FROM access_entries WHERE organisation_id = $1 AND object_type = $2 AND object_id = ANY($3::text[])",
    [organisationId, type, wanted],
  );
  const found = new Map<string, Listed>();
  for (const row of rows) {
    const thing = rule.thingFromRow(registry, type, row, organisationId);
    found.set(thing.id, { thing, principals: thing.accessKeys.filter((one) => one.endsWith("=own")).map((one) => one.slice(0, -"=own".length)) });
  }
  for (const { id, principal } of entries) found.get(id)?.principals.push(principal);
  return found;
}
