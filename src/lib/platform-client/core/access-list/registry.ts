/**
 * What a product declares about its things (SPEC-access-core 6.6, 9.8, 10.1, 10.7), and the one
 * way from a loaded row to an `AccessThing`.
 *
 * A mistake in the registry throws at start, a row without a registered column throws at the
 * first use. Both are deliberate: a `select` that forgets the parent column would otherwise
 * switch the parent check off without a sign.
 */
import { P, isProductKey, parsePrincipal } from "./principals";
import {
  AccessUsageError,
  type AccessRegistry,
  type AccessRegistryInput,
  type AccessThing,
  type ColumnMap,
  type CompanyKeys,
  type EntryInput,
  type PlaceAtCreate,
  type PrincipalKind,
  type RegisteredType,
  type StoredLevel,
  type ThingRef,
  type ThingType,
} from "./types";

const TYPE_NAME = /^[a-z_]{2,40}$/;

/** For these the place without an owner is the whole organisation's, not a product's (4). */
const CORE_PRODUCTS: readonly string[] = ["suite", "horaizon", "brain", "connections"];

/** The field names of 6.3, as the Labs write them. */
export const CAMEL_COLUMNS: Readonly<ColumnMap> = Object.freeze({
  id: "id",
  organisationId: "organisationId",
  ownerUserId: "ownerUserId",
  managedBy: "managedBy",
  createdBy: "createdBy",
  inherits: "inherits",
  accessVersion: "accessVersion",
  firstSharedAt: "firstSharedAt",
  privateHistory: "privateHistory",
  deletedAt: "deletedAt",
  deletedBy: "deletedBy",
  lockedAt: "lockedAt",
  purgeAfter: "purgeAfter",
  accessKeys: "accessKeys",
  createdAt: "createdAt",
});

export const SNAKE_COLUMNS: Readonly<ColumnMap> = Object.freeze({
  id: "id",
  organisationId: "organisation_id",
  ownerUserId: "owner_user_id",
  managedBy: "managed_by",
  createdBy: "created_by",
  inherits: "inherits",
  accessVersion: "access_version",
  firstSharedAt: "first_shared_at",
  privateHistory: "private_history",
  deletedAt: "deleted_at",
  deletedBy: "deleted_by",
  lockedAt: "locked_at",
  purgeAfter: "purge_after",
  accessKeys: "access_keys",
  createdAt: "created_at",
});

/** Used only when a type declares no `allowed` at all (10.1). */
const DEFAULT_ALLOWED: Partial<Record<PrincipalKind, StoredLevel>> = {
  user: "change",
  team: "change",
  org: "change",
  cap: "change",
};

/** Kinds a product may open to a human. The others come from the system or a migration. */
const HUMAN_KINDS: readonly string[] = ["user", "team", "org", "cap", "lab_group", "public"];
const LEVELS: readonly string[] = ["see", "use", "change"];
/** An id nobody has, to try the functions of a product at its start. */
const NOBODY = "00000000-0000-0000-0000-000000000000";

function has(object: object, name: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, name);
}

function wrong(message: string): AccessUsageError {
  return new AccessUsageError("REGISTRY_INVALID", message);
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function columnsOf(name: string, type: ThingType): Readonly<ColumnMap> {
  const columns: ColumnMap =
    type.columns === "camel"
      ? { ...CAMEL_COLUMNS }
      : type.columns === "snake"
        ? { ...SNAKE_COLUMNS }
        : { ...type.columns };
  if (type.idColumn !== undefined) columns.id = type.idColumn;
  for (const field of Object.keys(CAMEL_COLUMNS) as Array<keyof ColumnMap>) {
    const column: unknown = columns[field];
    if (field === "organisationId" && column === null) continue;
    if (!isText(column)) throw wrong(`Type ${name}: the column of ${field} is missing.`);
  }
  return Object.freeze(columns);
}

/** `{ expires: true }` and nothing beside it: a type erases by itself only when it says so (24b.6). */
function isRetention(value: unknown): boolean {
  if (value === undefined || value === "keep" || value === "keep-at-departure" || value === "deletable") return true;
  if (typeof value !== "object" || value === null) return false;
  return Object.keys(value).length === 1 && (value as { expires?: unknown }).expires === true;
}

function checkAllowed(name: string, type: ThingType): void {
  for (const [kind, level] of Object.entries(type.allowed ?? {})) {
    if (!HUMAN_KINDS.includes(kind)) {
      throw wrong(`Type ${name}: a person can never set an entry of kind ${kind}.`);
    }
    if (!LEVELS.includes(level as string)) {
      throw wrong(`Type ${name}: allowed.${kind} is no level.`);
    }
    if (kind === "public" && level === "change") {
      throw wrong(`Type ${name}: public is never more than "use".`);
    }
  }
}

function checkCompanyKeys(keys: CompanyKeys | null | undefined): void {
  if (keys === null || keys === undefined) return;
  if (!isText(keys.table) || !isText(keys.creatorColumn) || !isText(keys.frozenAtColumn)) {
    throw wrong("companyKeys needs a table, a creator column and a frozen-at column.");
  }
}

/** 24m.6. A column of the rule itself in its place would be read as "at rest", or be overwritten by `hold`. */
function checkHeld(name: string, type: ThingType, columns: Readonly<ColumnMap>): void {
  if (type.heldColumn === undefined) return;
  if (!isText(type.heldColumn)) throw wrong(`Type ${name}: heldColumn is the name of a column.`);
  if (Object.values(columns).includes(type.heldColumn)) {
    throw wrong(`Type ${name}: heldColumn has to be a column of its own.`);
  }
  // Every filter reads the keys of the parent while a thing inherits. They cannot say that this
  // one part of it is at rest, so a list would show what the rule refuses.
  if (type.parent !== undefined) {
    throw wrong(`Type ${name}: a contained thing is held with its ${type.parent.type}, so it has no heldColumn.`);
  }
}

/** What step 0 of the Labs added (24x, 24y). Each is off when it is not there. */
function checkOptions(name: string, type: ThingType): void {
  const flags = [
    ["noteCallingProduct", type.noteCallingProduct],
    ["askBeforeTrash", type.askBeforeTrash],
  ] as const;
  for (const [option, value] of flags) {
    if (value !== undefined && value !== true) throw wrong(`Type ${name}: ${option} is true, or left out.`);
  }
  if (type.askBeforeTrash === true && type.beforeChange === undefined) {
    throw wrong(`Type ${name}: askBeforeTrash needs beforeChange, or nobody is asked.`);
  }
  if (type.titlesOf !== undefined) {
    if (typeof type.titlesOf !== "function") throw wrong(`Type ${name}: titlesOf is a function.`);
    if (type.titleColumn !== null) throw wrong(`Type ${name}: a title comes from titleColumn or from titlesOf, not from both.`);
  }
  if (type.transferable !== undefined && typeof type.transferable !== "boolean") {
    throw wrong(`Type ${name}: transferable is true or false.`);
  }
  if (type.listChangedBy !== undefined && type.listChangedBy !== "change" && type.listChangedBy !== "owner") {
    throw wrong(`Type ${name}: listChangedBy is "change" or "owner".`);
  }
  const level = type.containerEntry;
  if (level !== undefined) {
    if (type.parent === undefined) throw wrong(`Type ${name}: containerEntry is for a contained type.`);
    if (!LEVELS.includes(level)) throw wrong(`Type ${name}: containerEntry is no level.`);
    if (level === "use" && !type.usable) throw wrong(`Type ${name}: nobody can use it, so containerEntry is "see" or "change".`);
  }
  if (type.placeAtCreate !== undefined) {
    if (typeof type.placeAtCreate !== "function") throw wrong(`Type ${name}: placeAtCreate is a function.`);
    if (type.parent !== undefined) throw wrong(`Type ${name}: a contained thing has the place of its ${type.parent.type}.`);
  }
  if (type.consentScope !== undefined) {
    const { within, names } = (type.consentScope ?? {}) as { within?: unknown; names?: unknown };
    if (typeof within !== "function" || typeof names !== "function") {
      throw wrong(`Type ${name}: consentScope needs the functions within and names.`);
    }
  }
}

/**
 * 24y.5. Between the check and the end somebody could get a thing back whose outside is gone, so there
 * has to be somebody who says no. What expires is erased while it is live: everybody could go on using
 * it between the steps, and no date would tell that it hangs.
 */
function checkOutsideErase(name: string, type: ThingType, above: ThingType | undefined): void {
  const step: unknown = type.outsideErase;
  if (step === undefined) return;
  const { begin, run } = (step ?? {}) as { begin?: unknown; run?: unknown };
  if (typeof begin !== "function" || typeof run !== "function") {
    throw wrong(`Type ${name}: outsideErase needs the functions begin and run.`);
  }
  for (const [its, declared] of [[name, type], [type.parent?.type ?? "", above]] as const) {
    if (declared === undefined) continue;
    if (typeof declared.beforeRestore !== "function") {
      throw wrong(`Type ${name}: outsideErase needs beforeRestore on ${its}, which answers ERASING while it runs.`);
    }
    if (typeof declared.retention === "object") {
      throw wrong(`Type ${name}: outsideErase does not go with retention { expires: true } on ${its}.`);
    }
  }
}

/** Names, never principals: a name cannot point at another product or organisation. */
function checkGroupsWithoutPerson(input: AccessRegistryInput): readonly string[] | undefined {
  const names: unknown = input.groupsWithoutPerson;
  if (names === undefined) return undefined;
  if (!Array.isArray(names)) throw wrong("groupsWithoutPerson is a list of names.");
  const platform = ["team-managers", "org-admins", "product-admins"];
  for (const name of names as unknown[]) {
    const whole = `group:${input.productKey}:${String(name)}:${NOBODY}`;
    const parsed = parsePrincipal(whole);
    if (typeof name !== "string" || platform.includes(name) || parsed?.kind !== "lab_group" || parsed.group !== name) {
      throw wrong(`groupsWithoutPerson: "${String(name)}" is no name of a group of this product.`);
    }
    if (input.adminLikeGroups?.includes(name)) {
      throw wrong(`groupsWithoutPerson: an admin role stands behind ${name}, so no machine carries it.`);
    }
  }
  if (new Set(names).size !== names.length) throw wrong("groupsWithoutPerson names a group twice.");
  return Object.freeze([...(names as string[])]);
}

/** Do machines carry this group (24x, N26)? Then it must not manage anything. */
export function isGroupWithoutPerson(registry: AccessRegistry, principal: string | null): boolean {
  if (registry.groupsWithoutPerson === undefined || principal === null) return false;
  const parsed = parsePrincipal(principal);
  return (
    parsed?.kind === "lab_group" &&
    parsed.productKey === registry.productKey &&
    parsed.group !== null &&
    registry.groupsWithoutPerson.includes(parsed.group)
  );
}

/** 24m.7, 24m.8 */
function checkChanges(name: string, type: ThingType): void {
  if (type.beforeChange !== undefined && typeof type.beforeChange !== "function") {
    throw wrong(`Type ${name}: beforeChange is a function.`);
  }
  const level = type.companyLevelAtCreate;
  if (level === undefined) return;
  if (!LEVELS.includes(level)) throw wrong(`Type ${name}: companyLevelAtCreate is no level.`);
  if (level === "use" && !type.usable) throw wrong(`Type ${name}: nobody can use it, so companyLevelAtCreate is "see" or "change".`);
}

/* --------------------------------------------------------------------------- the link (24m.8) */

function parsed(address: string, base?: string): URL | null {
  try {
    return new URL(address, base);
  } catch {
    return null;
  }
}

/**
 * A name under `.localhost`, which never leaves this computer (RFC 6761). The same form as in
 * `notifications` and `app-shell`: no label is empty, and a dot at the end is another name.
 */
const UNDER_LOCALHOST = /^(?:[^.]+\.)+localhost$/;

/** `undefined` stays `undefined`; everything else is an origin or an error. */
function suiteOriginOf(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const url = typeof value === "string" ? parsed(value) : null;
  const local = url !== null && (["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || UNDER_LOCALHOST.test(url.hostname));
  const safe = url?.protocol === "https:" || (url?.protocol === "http:" && local);
  // Nothing beside the origin: a path or a login in it would be dropped without a word.
  if (url === null || !safe || (value !== url.origin && value !== `${url.origin}/`)) {
    throw wrong("suiteOrigin is the origin of the Beyondles Suite, https://… without a path.");
  }
  return url.origin;
}

/** Where a `link` leads, read as a browser reads it. `null` = to an origin nobody configured. */
function placeOfLink(link: string, suiteOrigin: string | undefined): "product" | "suite" | null {
  if (/^https?:\/\/[^\s\\]+$/i.test(link)) {
    const url = parsed(link);
    const itself = url !== null && url.username === "" && url.password === "";
    return itself && suiteOrigin !== undefined && url.origin === suiteOrigin ? "suite" : null;
  }
  const inside = "https://inside.invalid";
  if (/^[\s\u0000-\u001f]*[a-z][a-z0-9+.-]*:/i.test(link)) return null;
  return parsed(link, inside)?.origin === inside ? "product" : null;
}

/** Asked with an id nobody has. A link that cannot answer for it is judged by `addressOf` later. */
function checkLink(name: string, type: ThingType, suiteOrigin: string | undefined): void {
  let link: unknown;
  try {
    link = type.link(type.idType === "uuid" ? NOBODY : "id");
  } catch {
    return;
  }
  if (typeof link !== "string" || placeOfLink(link, suiteOrigin) !== null) return;
  throw wrong(
    `Type ${name}: link is a path inside the product, or an address on the origin of the Suite (${
      suiteOrigin ?? "suiteOrigin is not set"
    }).`,
  );
}

/**
 * The full address of a thing: `appUrl` before a path, an address of the Suite as it is. `null` =
 * no link: the type cannot say one, or this id would lead to an origin nobody configured.
 */
export function addressOf(registry: AccessRegistry, ref: ThingRef, appUrl: string): string | null {
  if (!has(registry.types, ref.type)) return null;
  let link: unknown;
  try {
    link = typeOf(registry, ref.type).link(ref.id);
  } catch {
    return null;
  }
  const place = typeof link === "string" ? placeOfLink(link, registry.suiteOrigin) : null;
  if (place === null) return null;
  if (place === "suite") return link as string;
  const address = `${appUrl.replace(/\/+$/, "")}${link as string}`;
  const [here, there] = [parsed(appUrl), parsed(address)];
  // Without a slash in front, a path would become a part of the host name.
  const same = here !== null && there !== null && /^https?:$/.test(here.protocol) && here.origin === there.origin;
  return same && there.username === here.username ? address : null;
}

/** Checks and completes the declaration of a product. Called once, at module scope. */
export function defineAccessRegistry(input: AccessRegistryInput): AccessRegistry {
  if (!isProductKey(input.productKey)) {
    throw new AccessUsageError("PRODUCT_KEY_INVALID", "The product key is malformed or reserved.");
  }
  checkCompanyKeys(input.companyKeys);
  const groupsWithoutPerson = checkGroupsWithoutPerson(input);
  const suiteOrigin = suiteOriginOf(input.suiteOrigin);

  // Without a prototype: a type name is looked up with input from outside.
  const types: Record<string, RegisteredType> = Object.create(null) as Record<string, RegisteredType>;
  for (const [name, type] of Object.entries(input.types)) {
    if (!TYPE_NAME.test(name)) throw wrong(`"${name}" is no type name (^[a-z_]{2,40}$).`);
    if (!isText(type.table)) throw wrong(`Type ${name}: the table is missing.`);
    if (typeof type.usable !== "boolean") throw wrong(`Type ${name}: say whether it is usable.`);
    if (!isRetention(type.retention)) {
      throw wrong(`Type ${name}: retention is "keep", "keep-at-departure", "deletable" or { expires: true }.`);
    }
    checkAllowed(name, type);
    checkChanges(name, type);
    checkOptions(name, type);
    checkLink(name, type, suiteOrigin);
    if (type.sources !== undefined) {
      if (typeof type.sources !== "function") throw wrong(`Type ${name}: sources is a function.`);
      // Every reader is capped by his own levels on the sources, and the internet has none (24h.3).
      if (type.allowed?.public !== undefined) throw wrong(`Type ${name}: what is made from sources is never public.`);
    }
    if (type.parent !== undefined) {
      const parent = type.parent;
      if (!isText(parent.column) || !isText(parent.relation) || typeof parent.required !== "boolean") {
        throw wrong(`Type ${name}: parent needs column, relation and required.`);
      }
      const above = has(input.types, parent.type) ? input.types[parent.type] : undefined;
      if (above === undefined) throw wrong(`Type ${name}: the parent type ${parent.type} is unknown.`);
      // One level that can be switched off (5.3). The rule reads one parent and no further, so
      // a second level would be a list nobody looks at.
      if (above.parent !== undefined) {
        throw wrong(`Type ${name}: its parent ${parent.type} is contained itself. One level is allowed.`);
      }
      // What it inherits would come from the parent's list alone, past the sources of the parent.
      if (above.sources !== undefined) {
        throw wrong(`Type ${name}: its parent ${parent.type} is made from sources and can contain nothing.`);
      }
    }
    checkOutsideErase(name, type, type.parent === undefined ? undefined : input.types[type.parent.type]);
    const columns = columnsOf(name, type);
    checkHeld(name, type, columns);
    types[name] = Object.freeze({
      ...type,
      name,
      columns,
      idType: type.idType ?? "text",
    });
  }
  const registry: AccessRegistry = Object.freeze({
    productKey: input.productKey,
    core: input.core ?? CORE_PRODUCTS.includes(input.productKey),
    adminLikeGroups: Object.freeze([...(input.adminLikeGroups ?? [])]),
    types: Object.freeze(types),
    companyKeys: input.companyKeys,
    ...(suiteOrigin === undefined ? {} : { suiteOrigin }),
    ...(groupsWithoutPerson === undefined ? {} : { groupsWithoutPerson }),
  });
  for (const name of Object.keys(types)) placeAtCreateOf(registry, name, NOBODY);
  return registry;
}

/** The declared type, or `AccessUsageError`. A route turns an unknown type into its `404` first. */
export function typeOf(registry: AccessRegistry, type: string): RegisteredType {
  const found = has(registry.types, type) ? registry.types[type] : undefined;
  if (found === undefined) {
    throw new AccessUsageError("TYPE_UNKNOWN", "This type is not in the access registry.");
  }
  return found;
}

/**
 * Does erasing such a thing need the step outside: for itself, or for a type it contains (24y.5)? Then
 * `eraseThing` erases it, never `writeAccess`, and never inside another transaction.
 */
export function hasOutsideErase(registry: AccessRegistry, type: string): boolean {
  return (
    typeOf(registry, type).outsideErase !== undefined ||
    Object.values(registry.types).some((inside) => inside.parent?.type === type && inside.outsideErase !== undefined)
  );
}

/** The levels the dialog offers (9.8). */
export function levelsOffered(registry: AccessRegistry, type: string): StoredLevel[] {
  return typeOf(registry, type).usable ? ["see", "use", "change"] : ["see", "change"];
}

/**
 * The highest level a human may give to this kind of principal, or `null` when he may not name
 * it at all. A declared `allowed` replaces the defaults completely (10.1).
 */
export function allowedLevel(
  registry: AccessRegistry,
  type: string,
  kind: PrincipalKind,
): StoredLevel | null {
  const allowed = typeOf(registry, type).allowed ?? DEFAULT_ALLOWED;
  return has(allowed, kind) ? (allowed[kind] ?? null) : null;
}

/**
 * The kinds a person may name on such a thing (24z.15 d), or `null` when persons, teams and the company
 * are all among them: then the dialog says what it always said.
 */
export function kindsOffered(registry: AccessRegistry, type: string): PrincipalKind[] | null {
  const kinds = (HUMAN_KINDS as readonly PrincipalKind[]).filter((kind) => allowedLevel(registry, type, kind) !== null);
  return ["user", "team", "org"].every((kind) => kinds.includes(kind as PrincipalKind)) ? null : kinds;
}

/** "The Lab place" (4): who manages what a machine created without an owner. */
export function placeOf(registry: AccessRegistry, orgId: string): string {
  return registry.core ? P.orgAdmins(orgId) : P.productAdmins(registry.productKey, orgId);
}

/**
 * Who holds a new thing of this type, and its first list (24y.4), or `null` when the type leaves that
 * to the creator. Checked at every call: the function of the product may answer something else for a
 * real organisation than for the one it was tried with.
 */
export function placeAtCreateOf(registry: AccessRegistry, type: string, orgId: string): Required<PlaceAtCreate> | null {
  const declared = typeOf(registry, type);
  if (declared.placeAtCreate === undefined) return null;
  const refused = (why: string): AccessUsageError => wrong(`Type ${type}: placeAtCreate ${why}`);
  let answer: { managedBy?: unknown; entries?: unknown } | null | undefined;
  try {
    answer = declared.placeAtCreate(orgId);
  } catch (error) {
    throw Object.assign(refused("threw."), { cause: error });
  }
  if (!Array.isArray(answer?.entries)) throw refused("answers { managedBy?, entries }.");

  const org = P.org(orgId);
  const here = org.slice("org:".length);
  const ownGroup = (principal: unknown): boolean => {
    const parsed = parsePrincipal(principal);
    return parsed?.kind === "lab_group" && parsed.productKey === registry.productKey && parsed.organisationId === here;
  };
  const place = placeOf(registry, orgId);
  const managedBy = answer.managedBy === undefined ? place : answer.managedBy;
  if (typeof managedBy !== "string" || (managedBy !== place && !ownGroup(managedBy))) {
    throw refused("names a manager that is neither the Lab place nor a group of this product in this organisation.");
  }
  if (isGroupWithoutPerson(registry, managedBy)) throw refused("names a manager that machines carry (groupsWithoutPerson).");

  const entries: EntryInput[] = [];
  const named = new Set([managedBy]);
  for (const entry of answer.entries as Array<Partial<EntryInput> | null>) {
    const { principal, level } = entry ?? {};
    if (typeof principal !== "string" || (principal !== org && !ownGroup(principal))) {
      throw refused("names somebody who is neither the company nor a group of this product in this organisation.");
    }
    if (named.has(principal)) throw refused("names one principal twice.");
    named.add(principal);
    // What nobody could put back by hand must not stand there from the start (24x.13).
    const highest = allowedLevel(registry, type, principal === org ? "org" : "lab_group");
    const fits =
      level !== undefined &&
      levelsOffered(registry, type).includes(level) &&
      highest !== null &&
      LEVELS.indexOf(level) <= LEVELS.indexOf(highest);
    if (!fits) throw refused("gives a level the type does not offer, or one above its `allowed`.");
    entries.push({ principal, level });
  }
  return { managedBy, entries };
}

/* -------------------------------------------------------------------------------- rows */

/** A loaded row (Prisma or pg) as the rule reads it. Throws when a registered column is missing. */
export function thingFromRow(
  registry: AccessRegistry,
  type: string,
  row: Record<string, unknown>,
  orgId: string,
): AccessThing {
  const declared = typeOf(registry, type);
  const read = (column: string): unknown => {
    if (!has(row, column) || row[column] === undefined) {
      throw new AccessUsageError(
        "COLUMN_MISSING",
        `The row of type ${type} was loaded without the column ${column}.`,
      );
    }
    return row[column];
  };
  const invalid = (column: string): AccessUsageError =>
    new AccessUsageError("COLUMN_INVALID", `The column ${column} of type ${type} has a wrong value.`);

  const id = (column: string): string => {
    const value = read(column);
    if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
    if (typeof value !== "string" || value === "") throw invalid(column);
    return value;
  };
  // An empty string is the old way of saying "nobody" (6.3).
  const textOrNull = (column: string): string | null => {
    const value = read(column);
    if (value === null || value === "") return null;
    if (typeof value !== "string") throw invalid(column);
    return value;
  };
  const date = (column: string): Date | null => {
    const value = read(column);
    if (value === null) return null;
    const parsed = value instanceof Date ? value : typeof value === "string" ? new Date(value) : null;
    // Never read as "not trashed" or "not locked".
    if (parsed === null || Number.isNaN(parsed.getTime())) throw invalid(column);
    return parsed;
  };

  const { columns, parent } = declared;
  // Every registered column, also the ones the rule does not read: a row that lacks one was not
  // loaded for this purpose.
  for (const column of Object.values(columns) as Array<string | null>) {
    if (column !== null) read(column);
  }

  let parentId: string | null = null;
  if (parent !== undefined) {
    const value = read(parent.column);
    if (value !== null) parentId = id(parent.column);
    else if (parent.required) throw invalid(parent.column);
  }
  const inherits = read(columns.inherits);
  if (typeof inherits !== "boolean") throw invalid(columns.inherits);
  const accessVersion = read(columns.accessVersion);
  if (typeof accessVersion !== "number" || !Number.isInteger(accessVersion)) {
    throw invalid(columns.accessVersion);
  }
  const accessKeys = read(columns.accessKeys);
  if (!Array.isArray(accessKeys) || !accessKeys.every((key) => typeof key === "string")) {
    throw invalid(columns.accessKeys);
  }

  let held = false;
  if (declared.heldColumn !== undefined) {
    const value = read(declared.heldColumn);
    if (value !== null && typeof value !== "string") throw invalid(declared.heldColumn);
    // An empty text is a reason nobody wrote down. It is not "free".
    held = value !== null;
  }

  return {
    organisationId: columns.organisationId === null ? orgId : id(columns.organisationId),
    type,
    id: id(columns.id),
    ownerUserId: textOrNull(columns.ownerUserId),
    managedBy: textOrNull(columns.managedBy),
    inherits,
    parentId,
    accessVersion,
    accessKeys: [...(accessKeys as string[])],
    deletedAt: date(columns.deletedAt),
    deletedBy: textOrNull(columns.deletedBy),
    lockedAt: date(columns.lockedAt),
    purgeAfter: date(columns.purgeAfter),
    // Loading them is a question to the database: `loadThing` asks it, a row alone does not know.
    ...(declared.sources === undefined ? {} : { sources: null }),
    ...(held ? { held: true } : {}),
  };
}

/* ------------------------------------------------------------------ keeping them inside */

/**
 * The fields of 6.3 for Prisma's `omit`. Two objects, because Prisma refuses a field its model
 * does not have: `omit: omitAccessFields.camel`.
 */
export const omitAccessFields = Object.freeze({
  camel: Object.freeze({
    managedBy: true,
    createdBy: true,
    inherits: true,
    accessVersion: true,
    firstSharedAt: true,
    privateHistory: true,
    deletedAt: true,
    deletedBy: true,
    lockedAt: true,
    purgeAfter: true,
    accessKeys: true,
  } as const),
  snake: Object.freeze({
    managed_by: true,
    created_by: true,
    inherits: true,
    access_version: true,
    first_shared_at: true,
    private_history: true,
    deleted_at: true,
    deleted_by: true,
    locked_at: true,
    purge_after: true,
    access_keys: true,
  } as const),
});

export type AccessFieldKey =
  | keyof typeof omitAccessFields.camel
  | keyof typeof omitAccessFields.snake;

/**
 * A copy of the row without the fields of 6.3, in both spellings. One row only: a nested row
 * is stripped by its own call.
 */
export function stripAccessFields<R extends object>(row: R): Omit<R, AccessFieldKey> {
  const copy = { ...row } as Record<string, unknown>;
  for (const field of Object.keys(omitAccessFields.camel)) delete copy[field];
  for (const field of Object.keys(omitAccessFields.snake)) delete copy[field];
  return copy as Omit<R, AccessFieldKey>;
}
