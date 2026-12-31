/**
 * `import-slots` (SPEC-access-core 24m.2): the slots of a product that moves to the access lists after
 * this one. What works today goes on, so nobody is asked again: the using product writes down which of
 * its things use which things here, and an operator reads that file in, once.
 *
 * It skips the yes of the owner, so it is narrow on purpose: no route, no token, only slots without any
 * row, and nothing that was exported after the using product had switched. From then on a slot goes
 * through `consents/register`, where the owner is asked.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { isTakenId } from "./map";
import { MigrationError, type MigrationConfig } from "./migrate";
import { columnsOf, quoted, typeOf, type AccessRule, type AccessThing, type SlotConsent, type SqlExecutor } from "./rule";

/** One fixed slot of a using thing. Ids and principals only, never a name or a title. */
export interface SlotItem {
  /** `thing:<product>/<type>/<id>`, or `cap:<id>` from Beyondles HorAIzon. */
  usedBy: string;
  /** The used thing, in the product that reads the file. */
  type: string;
  id: string;
  slot: string;
  scope: Record<string, unknown>;
  /** Everybody the using thing is for, its owner included. */
  circle: readonly string[];
}

/** One organisation, one using product, one product whose things are used. Its SHA-256 lies beside it. */
export interface SlotFile {
  schemaVersion: 1;
  product: string;
  usedProduct: string;
  organisationId: string;
  /** With its zone. When the slots were read, so none of them is younger. */
  exportedAt: string;
  items: SlotItem[];
}

export interface ImportSlotsOptions {
  file: string;
  /** When the using product switched to the lists. */
  switched: Date;
  /** Without it nothing is written. */
  apply?: boolean;
}

type SlotPlace = Pick<SlotItem, "usedBy" | "type" | "id" | "slot">;
export interface ImportSlotsResult {
  product: string;
  /** Written, or without `apply`: what would be. */
  slots: SlotPlace[];
  /** Left alone because the slot has a row already: given, asked, declined or ended. */
  present: SlotPlace[];
  /** Left alone because the slot has a row for another thing: it was filled anew, or somebody decided there. */
  taken: SlotPlace[];
  /** Left alone because nobody owns or manages the used thing (the clearing list, 19.1). */
  clearing: SlotPlace[];
}

/** What the package stores as the slot of an entry. An entry is no slot (12.3). */
const ENTRY = "entry";
const CIRCLE_MAX = 5_001;
/** What the platform takes as `before` and `after` of one event (16.5). */
const EVENT_BYTES_MAX = 4_096;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const wrong = (what: string) => new MigrationError("SLOTS_WRONG", `${what} Nothing of the file was taken.`);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const only = (value: Record<string, unknown>, names: readonly string[]) => Object.keys(value).every((name) => names.includes(name));
const isText = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max && !value.includes("\u0000");

/** A moment with its zone, or `null`. Without one, two computers would read two moments. */
export function momentOf(value: unknown): Date | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const moment = new Date(value);
  return Number.isNaN(moment.getTime()) ? null : moment;
}

/** What is wrong with a slot, as one word that repeats nothing of the file. */
function itemProblem(rule: AccessRule, item: unknown, product: string, organisationId: string): string | null {
  if (!isRecord(item) || !only(item, ["usedBy", "type", "id", "slot", "scope", "circle"])) return "members";
  const using = rule.parsePrincipal(item.usedBy);
  const its = using?.kind === "cap" ? product === "horaizon" : using?.kind === "thing" && using.principal.startsWith(`thing:${product}/`);
  if (!its) return "usedBy";
  if (!isText(item.type, 40) || !isText(item.id, 128)) return "type or id";
  if (!isText(item.slot, 128) || item.slot === ENTRY) return "slot";
  // Names with a "$" are marks of the package itself.
  if (!isRecord(item.scope) || Object.keys(item.scope).some((name) => name.startsWith("$"))) return "scope";
  const { circle } = item;
  if (!Array.isArray(circle) || circle.length === 0 || circle.length > CIRCLE_MAX) return "circle";
  const known = circle.every((one) => {
    const parsed = rule.parsePrincipal(one);
    return parsed !== null && (parsed.organisationId === null || parsed.organisationId === organisationId);
  });
  return known ? null : "circle";
}

const placeKey = ({ type, id, usedBy, slot }: SlotPlace) => JSON.stringify([type, id, usedBy, slot]);
const slotKey = ({ usedBy, slot }: Pick<SlotPlace, "usedBy" | "slot">) => JSON.stringify([usedBy, slot]);

function checkSlotFile(rule: AccessRule, value: unknown): SlotFile {
  if (!isRecord(value) || !only(value, ["schemaVersion", "product", "usedProduct", "organisationId", "exportedAt", "items"])) {
    throw wrong("This is no slot file.");
  }
  const { schemaVersion, product, usedProduct, organisationId, exportedAt, items } = value;
  if (schemaVersion !== 1 || !isText(product, 40) || !isText(usedProduct, 40) || !isText(organisationId, 36) || !Array.isArray(items)) {
    throw wrong("This is no slot file of version 1.");
  }
  if (product === usedProduct) throw wrong("Slots inside one product come with its own move.");
  if (momentOf(exportedAt) === null) throw wrong("The date of the export needs a time and a zone.");
  const places = new Set<string>();
  for (const [at, item] of items.entries()) {
    const problem = itemProblem(rule, item, product, organisationId);
    if (problem !== null) throw wrong(`Wrong in item ${at + 1}: ${problem}.`);
    const key = placeKey(item as SlotItem);
    if (places.has(key)) throw wrong(`Item ${at + 1} is there twice.`);
    places.add(key);
  }
  return value as unknown as SlotFile;
}

/** For the using product: writes the file and its checksum, and only one that `importSlots` would take. Answers its path. */
export function writeSlotFile(rule: AccessRule, folder: string, content: Omit<SlotFile, "schemaVersion">): string {
  const file = checkSlotFile(rule, { schemaVersion: 1, ...content });
  mkdirSync(folder, { recursive: true });
  const path = join(folder, `access-slots.${file.product}.${file.usedProduct}.${file.organisationId}.json`);
  const text = `${JSON.stringify(file, null, 2)}\n`;
  writeFileSync(path, text);
  writeFileSync(`${path}.sha256`, `${sha256(text)}\n`);
  return path;
}

function readSlotFile(rule: AccessRule, path: string): SlotFile {
  if (!existsSync(path) || !existsSync(`${path}.sha256`)) {
    throw new MigrationError("NO_SLOTS_FILE", "There is no such file with a checksum beside it.");
  }
  const text = readFileSync(path, "utf8");
  if (readFileSync(`${path}.sha256`, "utf8").trim() !== sha256(text)) {
    throw new MigrationError("SLOTS_CHECKSUM", "The file was changed after it was written. Nothing of it was taken.");
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw wrong("This is no JSON.");
  }
  return checkSlotFile(rule, value);
}

/** Reads the file and writes what is missing, in one transaction: all of the file or nothing. */
export async function importSlots(
  config: Pick<MigrationConfig, "rule" | "registry" | "transaction" | "now">,
  organisationId: string,
  options: ImportSlotsOptions,
): Promise<ImportSlotsResult> {
  const { rule, registry } = config;
  const now = (config.now ?? (() => new Date()))();
  const file = readSlotFile(rule, options.file);
  if (file.organisationId !== organisationId || file.usedProduct !== registry.productKey) {
    throw wrong("This file belongs to another organisation or product.");
  }
  if (!(options.switched.getTime() <= now.getTime())) {
    throw new MigrationError("SLOTS_TOO_LATE", "The switch of the using product lies in the future. Name the moment it really happened.");
  }
  if ((momentOf(file.exportedAt) as Date).getTime() > options.switched.getTime()) {
    throw new MigrationError("SLOTS_TOO_LATE", "The file was exported after the using product switched. Slots of that time are registered, and their owners asked.");
  }

  return config.transaction(organisationId)(async (tx) => {
    await refuseOwnMove(tx, organisationId);
    const apply = options.apply === true;
    const things = await thingsOf(config, tx, organisationId, file.items, apply);
    const missing = file.items.filter(({ type, id }) => !things.has(JSON.stringify([type, id])));
    if (missing.length > 0) {
      const names = [...new Set(missing.map(({ type, id }) => `${type} ${id}`))];
      const more = names.length > 50 ? ` and ${names.length - 50} more` : "";
      // One answer for "not there" and "of another organisation".
      throw new MigrationError("SLOTS_THING_UNKNOWN", `Not in this organisation: ${names.slice(0, 50).join(", ")}${more}. Nothing of the file was taken.`);
    }
    const filled = await filledPlaces(tx, organisationId, file.items);
    const result: ImportSlotsResult = { product: file.product, slots: [], present: [], taken: [], clearing: [] };
    const batchId = randomUUID();
    for (const [at, item] of file.items.entries()) {
      const place = { usedBy: item.usedBy, type: item.type, id: item.id, slot: item.slot };
      const listed = things.get(JSON.stringify([item.type, item.id])) === true;
      if (filled.places.has(placeKey(item))) result.present.push(place);
      else if (filled.slots.has(slotKey(item))) result.taken.push(place);
      else if (!listed) result.clearing.push(place);
      // Its event would be refused by the platform and sent again for ever (24z.17 d). Said without --apply too.
      else if (!isTakenId(item.id)) throw wrong(`Wrong in item ${at + 1}: the platform takes no such id of a thing. Give the thing a new id first.`);
      else if (!apply || (await writeSlot(config, tx, organisationId, item, batchId, now))) result.slots.push(place);
      else result.present.push(place);
    }
    return result;
  });
}

/** While this product moves itself, slots belong into its own map: its final run writes these rows again. */
async function refuseOwnMove(tx: SqlExecutor, organisationId: string): Promise<void> {
  const rows = await tx.query<{ completed: boolean }>(
    "SELECT completed_at IS NOT NULL AS completed FROM access_migration WHERE organisation_id = $1 FOR SHARE",
    [organisationId],
  );
  // No row at all: an organisation that came after the switch of this product.
  if (rows[0]?.completed === false) {
    throw new MigrationError("NOT_COMPLETE", "This product has not finished its own move here. Hand the slots in with its migration map instead.");
  }
}

/**
 * The used things that are there, by type and id. `false` = nobody has a key to it. With `lock` the rows stay
 * locked, in the order of every other write of consents, so what a person decides meanwhile is seen or waits.
 */
async function thingsOf(
  { rule, registry }: Pick<MigrationConfig, "rule" | "registry">,
  tx: SqlExecutor,
  organisationId: string,
  items: readonly SlotItem[],
  lock: boolean,
): Promise<Map<string, boolean>> {
  const load = async (type: string, ids: readonly string[], more: string): Promise<Map<string, AccessThing>> => {
    const declared = typeOf(registry, type);
    const { table, columns } = declared;
    const rows = await tx.query(
      `SELECT ${columnsOf(declared).map(quoted).join(", ")} FROM ${quoted(table)} WHERE ${quoted(columns.id)}::text = ANY($1::text[]) ORDER BY ${quoted(columns.id)}::text COLLATE "C"${more}`,
      [[...new Set(ids)]],
    );
    return new Map(rows.map((row) => rule.thingFromRow(registry, type, row, organisationId)).map((thing) => [thing.id, thing]));
  };
  const found = new Map<string, boolean>();
  for (const type of [...new Set(items.map((item) => item.type))].sort()) {
    if (!Object.prototype.hasOwnProperty.call(registry.types, type)) continue;
    const things = await load(type, items.filter((item) => item.type === type).map(({ id }) => id), lock ? " FOR UPDATE" : "");
    const above = typeOf(registry, type).parent;
    const parentIds = [...things.values()].map(({ parentId }) => parentId).filter((id): id is string => id !== null);
    const parents = above === undefined || parentIds.length === 0 ? new Map<string, AccessThing>() : await load(above.type, parentIds, "");
    for (const thing of things.values()) {
      const parent = thing.parentId === null ? null : parents.get(thing.parentId);
      // Without its parent, or inside something of another organisation, nobody has a level on it.
      if (thing.organisationId !== organisationId || parent === undefined || (parent !== null && parent.organisationId !== organisationId)) continue;
      const keys = [...thing.accessKeys, ...(thing.inherits && parent !== null ? parent.accessKeys : [])];
      found.set(JSON.stringify([type, thing.id]), keys.length > 0);
    }
  }
  return found;
}

/**
 * Every place and every slot that had a row before this file. An ended one counts: somebody has decided there.
 * A row the package keeps on a SOURCE of what is in the slot (12.5) says nothing about the slot itself.
 */
async function filledPlaces(
  tx: SqlExecutor,
  organisationId: string,
  items: readonly SlotItem[],
): Promise<{ places: Set<string>; slots: Set<string> }> {
  const rows = await tx.query<SlotPlace & { asSource: boolean } & Record<string, unknown>>(
    `SELECT DISTINCT used_by AS "usedBy", object_type AS type, object_id AS id, slot_or_kind AS slot,
            COALESCE(scope ->> '$asSource' = 'true', false) AS "asSource" FROM access_consents
      WHERE organisation_id = $1 AND used_by = ANY($2::text[])`,
    [organisationId, [...new Set(items.map(({ usedBy }) => usedBy))]],
  );
  return { places: new Set(rows.map(placeKey)), slots: new Set(rows.filter(({ asSource }) => !asSource).map(slotKey)) };
}

async function writeSlot(
  { registry }: Pick<MigrationConfig, "registry">,
  tx: SqlExecutor,
  organisationId: string,
  { usedBy, type, id, slot, scope, circle: named }: SlotItem,
  batchId: string,
  now: Date,
): Promise<boolean> {
  const consentId = randomUUID();
  const circle = [...new Set(named)].sort();
  const rows = await tx.query(
    `INSERT INTO access_consents
       (id, organisation_id, object_type, object_id, used_by, slot_or_kind, scope, circle, requested_at, given_at, origin)
     VALUES ($1::text::uuid, $2, $3, $4, $5, $6, $7::text::jsonb, $8::text[], $9::timestamptz, $9::timestamptz, 'migration')
     ON CONFLICT DO NOTHING RETURNING 1`,
    [consentId, organisationId, type, id, usedBy, slot, JSON.stringify(scope), circle, now],
  );
  if (rows.length === 0) return false;
  for (const part of inEvents(circle, { consentId, usedBy, slot, origin: "migration" })) {
    await tx.query(
      `INSERT INTO access_events
         (id, organisation_id, object_type, object_id, action, via, after, batch_id, created_at, next_attempt_at)
       VALUES ($1::text::uuid, $2, $3, $4, 'access.consent_given', $5::text::jsonb, $6::text::jsonb, $7::text::uuid, $8::timestamptz, $8::timestamptz)
       RETURNING 1`,
      [randomUUID(), organisationId, type, id, JSON.stringify({ svc: registry.productKey }), JSON.stringify(part), batchId, now],
    );
  }
  const consent: SlotConsent = {
    id: consentId, ref: { type, id, organisationId }, usedBy, slotOrKind: slot, scope, circle,
    requestedLevel: null, requestedBy: null, givenBy: null, givenAt: now, origin: "migration", endedAt: null,
  };
  await typeOf(registry, type).hooks?.onConsentChanged?.(tx, consent);
  return true;
}

/** The line of the protocol, or several when the circle is too long for one. Nobody is left out (16.5). */
function inEvents(circle: readonly string[], facts: Record<string, unknown>): Array<Record<string, unknown>> {
  const base = Buffer.byteLength(JSON.stringify({ ...facts, circle: [] }));
  const parts: string[][] = [[]];
  let size = base;
  for (const principal of circle) {
    const more = principal.length + 3;
    if (size + more > EVENT_BYTES_MAX) {
      parts.push([]);
      size = base;
    }
    (parts[parts.length - 1] as string[]).push(principal);
    size += more;
  }
  return parts.map((part) => ({ ...facts, circle: part }));
}
