import type { AccessRequirement, FunctionEffect, FunctionEntry } from "./manifest";
import { tokenize, type ExpressToken } from "./readers/express";
import { pagePathOf } from "./readers/next-app-router";
import { basenameOf, dirnameOf, joinPath, type SourceFiles } from "./readers/source-files";
import { BASE_SCOPES, hasScopesFor, type GrantedScopes } from "./scopes";

/**
 * The build checks of the access lists (access-core contract, sections 20.2, 20.4, 6.6 and 9.3).
 * Pure functions over the functions manifest and the `SourceFiles` facade. Every problem is one
 * readable line; an empty array means the check holds. A product runs them in its unit tests.
 *
 *   (access 1)  a function has no `access`                                   accessManifestProblems
 *   (access 2)  a function costs or acts outside, but level `see` is enough  accessManifestProblems
 *   (access 3)  a route file belongs to no function                          accessRouteProblems
 *   (access 4)  a type is not in the registry, or nobody can see it          accessManifestProblems
 *   (access 5)  purge, transfer, share, request decision not `humanOnly`     accessManifestProblems
 *   (access 6)  a call of an outward door without the effect                 accessEffectProblems
 *   (access 7)  a writing function asks for reading scopes only              accessManifestProblems
 *   (access 8)  `principalsOf` without a mode, or `session` elsewhere        principalsModeProblems
 *   (guard write)     access fields written outside the shared code          accessWriteProblems
 *   (guard spread)    `...whereAccess(` overwrites an `OR`                   whereAccessSpreadProblems
 *   (guard unfiltered) a query on a registry table without the rule          unfilteredAccessProblems
 *
 * What these checks are, and are not: they read source TEXT (tokens, so comments never count and a
 * string counts only when it is SQL). They find a forgotten check; they do not prove that a check
 * that is there is the right one. That is the job of the leak kit, which calls every function.
 * Known limits, on purpose without a guess: table or model names put together at run time
 * (`db[model]`, `"FROM " + table`), relations loaded through `include`, and SQL whose condition is
 * added in another statement (the last one is reported, not missed).
 *
 * Every exception is a list `{ name: "reason" }`. A reason has at least 10 characters, and an
 * exception that is no longer needed is a problem of its own, so the lists cannot rot.
 */

/** Exceptions: name to written reason. */
export type ReasonList = Readonly<Record<string, string>>;

export const ACCESS_REASON_MIN_LENGTH = 10;

// The check reads names, scopes and paths only: any scope union, any schema type.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyEntry = FunctionEntry<any, any>;
export type AccessFunctions = Readonly<Record<string, AnyEntry>>;

const goodReason = (reason: unknown): boolean =>
  typeof reason === "string" && reason.trim().length >= ACCESS_REASON_MIN_LENGTH;

const own = <T>(record: Readonly<Record<string, T>> | undefined, name: string): T | undefined =>
  record && Object.prototype.hasOwnProperty.call(record, name) ? record[name] : undefined;

/** Reasons that are too short, and exceptions nothing uses any more. */
function reasonProblems(label: string, what: string, list: ReasonList | undefined, used: ReadonlySet<string>): string[] {
  return Object.entries(list ?? {}).flatMap(([name, reason]) => {
    if (!goodReason(reason)) return [`${label} ${what} "${name}": the reason needs at least ${ACCESS_REASON_MIN_LENGTH} characters`];
    return used.has(name) ? [] : [`${label} ${what} "${name}" is not needed (any more); remove it`];
  });
}

/* --------------------------------------------------------------- the manifest: rules 1, 2, 4, 5, 7 */

export interface AccessManifestOptions {
  /** Rule 1: every function needs `access`. Default false (a product that has not moved yet). */
  requireAccess?: boolean;
  /** The types of the product's access registry. Given: rule 4 is checked. */
  registryTypes?: readonly string[];
  /**
   * Things made from several things that have no list and are no type of the registry (a report over
   * several products): the same names as in `derived` of the leak suite. A type that declares
   * `sources` stays in `registryTypes`.
   */
  derivedTypes?: readonly string[];
  /** Rule 5: functions that look like one of the four kinds and are none, or run without a person. */
  humanOnlyExempt?: ReasonList;
  /** Rule 7: functions that look like writing ones and only read. */
  readOnlyExempt?: ReasonList;
  /** Rule 7: further last words of a scope that only read, beside `READING_SCOPE_WORDS`. */
  readingScopeWords?: readonly string[];
}

/** The last word of a scope that only reads (`read`, `notes:read`, `leadlab:leads:list`). */
export const READING_SCOPE_WORDS: readonly string[] = ["read", "list", "view", "search", "see"];

const TYPE_NAME = /^[a-z_]{2,40}$/;
const ENTRY_LEVELS: readonly unknown[] = ["see", "use", "change"];
const ROLES: readonly unknown[] = ["org-admin", "product-admin", "team-manager", "lab-group", "platform-operator"];
const STEPS: readonly unknown[] = ["owner-or-product-admin", "product-admin", "publish-right", "lab-group"];
/** The kinds a step (`and`) belongs to. Anywhere else it would be a promise nobody reads. */
const KINDS_WITH_STEP: readonly unknown[] = ["thing", "company-thing", "list", "create"];
const EFFECTS: readonly unknown[] = ["cost", "outward"];

const isText = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

function thingRefProblem(ref: unknown, levels: readonly unknown[], where: string): string | null {
  const { type, level, idParam } = (ref ?? {}) as Record<string, unknown>;
  if (typeof type !== "string" || !TYPE_NAME.test(type)) return `${where} has no valid type`;
  if (!levels.includes(level)) return `${where} has the unknown level ${JSON.stringify(level)}`;
  if (!isText(idParam)) return `${where} has no idParam`;
  return null;
}

function stepProblem(access: Readonly<Record<string, unknown>>): string | null {
  const step = access["and"] as Record<string, unknown> | null | undefined;
  if (step === undefined) return null;
  if (!KINDS_WITH_STEP.includes(access["kind"])) return `access.and does not belong to the kind ${JSON.stringify(access["kind"])}`;
  if (typeof step !== "object" || step === null) return "access.and must be an object";
  if (!STEPS.includes(step["needs"])) return `access.and needs the unknown step ${JSON.stringify(step["needs"])}`;
  if (step["needs"] === "lab-group" && !isText(step["group"])) return "access.and needs a lab-group without naming it (group)";
  if (step["present"] !== undefined && step["present"] !== true) return "access.and.present can only be true";
  const aboutNothing = (access["kind"] === "list" || access["kind"] === "create") && access["inside"] === undefined;
  return step["needs"] === "owner-or-product-admin" && aboutNothing
    ? "access.and asks for the owner, but the function names no thing"
    : null;
}

function raiseProblem(access: Readonly<Record<string, unknown>>): string | null {
  const raise = access["raise"];
  if (raise === undefined) return null;
  if (access["kind"] !== "thing") return `access.raise does not belong to the kind ${JSON.stringify(access["kind"])}`;
  if (!Array.isArray(raise) || raise.length === 0) return "access.raise must be a list with at least one line";
  for (const line of raise as unknown[]) {
    const { param, equals, level } = (line ?? {}) as Record<string, unknown>;
    if (!isText(param)) return "access.raise has a line without a parameter (param)";
    if (!isText(equals)) return "access.raise has a line without a value (equals)";
    if (!ENTRY_LEVELS.includes(level)) return `access.raise has the unknown level ${JSON.stringify(level)}`;
    const base = access["level"];
    if (base === "own" || ENTRY_LEVELS.indexOf(level) <= ENTRY_LEVELS.indexOf(base)) {
      return `access.raise to ${JSON.stringify(level)} is not above the level ${JSON.stringify(base)}`;
    }
  }
  return null;
}

/** What is wrong with `access` beside the rest of its function: a word the doors would not keep. */
function doorProblem(access: AccessRequirement, entry: AnyEntry): string | null {
  if ("and" in access && access.and?.present === true && entry.humanOnly !== true) {
    return "access.and asks for a person at the screen (present), but the function is not humanOnly";
  }
  if (access.kind !== "credential") return null;
  if (!entry.scopes.some(isText)) return "access is a credential without a scope word; nothing else would decide";
  if (entry.humanOnly === true) return "access is a credential, and that is no person; it cannot be humanOnly";
  const { screen } = entry;
  return screen && ("action" in screen || "page" in screen) ? "access is a credential, but the function has a screen door" : null;
}

/** What is wrong with the shape itself. The types say it too; JavaScript products have no compiler. */
function shapeProblem(access: AccessRequirement): string | null {
  const value = access as unknown as Record<string, unknown> | null;
  if (typeof value !== "object" || value === null) return "access must be an object";
  return kindProblem(access, value) ?? stepProblem(value) ?? raiseProblem(value);
}

function kindProblem(access: AccessRequirement, value: Readonly<Record<string, unknown>>): string | null {
  switch (access.kind) {
    case "company-thing":
      return thingRefProblem({ ...access, idParam: "-" }, [...ENTRY_LEVELS, "own"], "access");
    case "credential":
      return goodReason(access.reason) ? null : `access is a credential; the reason needs at least ${ACCESS_REASON_MIN_LENGTH} characters`;
    case "thing": {
      const main = thingRefProblem(access, [...ENTRY_LEVELS, "own"], "access");
      if (main) return main;
      if (access.also === undefined) return null;
      if (!Array.isArray(access.also)) return "access.also must be a list";
      return access.also.map((ref) => thingRefProblem(ref, ENTRY_LEVELS, "access.also")).find((problem) => problem !== null) ?? null;
    }
    case "list": {
      const main = thingRefProblem({ ...access, idParam: "-" }, ENTRY_LEVELS, "access");
      return main ?? (access.inside === undefined ? null : thingRefProblem(access.inside, ENTRY_LEVELS, "access.inside"));
    }
    case "public":
      return thingRefProblem({ ...access, idParam: "-" }, ["see", "use"], "access");
    case "create":
      if (typeof access.type !== "string" || !TYPE_NAME.test(access.type)) return "access has no valid type";
      return access.inside === undefined ? null : thingRefProblem(access.inside, ENTRY_LEVELS, "access.inside");
    case "role":
      if (!ROLES.includes(access.needs)) return `access needs the unknown role ${JSON.stringify(access.needs)}`;
      return access.needs === "lab-group" && !isText(access.group) ? "access needs a lab-group without naming it (group)" : null;
    case "person":
      return null;
    case "service":
      return Array.isArray(access.callers) && access.callers.length > 0 && access.callers.every(isText)
        ? null
        : "access names no calling product (callers)";
    case "open":
      return goodReason(access.reason) ? null : `access is open; the reason needs at least ${ACCESS_REASON_MIN_LENGTH} characters`;
    default:
      return `access has the unknown kind ${JSON.stringify(value["kind"])}`;
  }
}

/** Every registry type an access requirement names. */
function typesOf(access: AccessRequirement): string[] {
  switch (access.kind) {
    case "thing":
      return [access.type, ...(access.also ?? []).map((ref) => ref.type)];
    case "create":
    case "list":
      return [access.type, ...(access.inside ? [access.inside.type] : [])];
    case "public":
    case "company-thing":
      return [access.type];
    default:
      return [];
  }
}

/** What nobody can keep about a thing made from others: it has no owner, no place and no address (5.4, 24h.3). */
function derivedProblem(access: AccessRequirement, derived: ReadonlySet<string>): string | null {
  if (!("type" in access) || !derived.has(access.type)) return null;
  if (access.kind === "public") return `"${access.type}" is made from others and never public`;
  if (access.kind === "company-thing") return `"${access.type}" is made from others and not the one thing of a company`;
  return levelIn(access) === "own" ? `nobody owns a "${access.type}", which is made from others; no level "own" can be met` : null;
}

const levelIn = (access: AccessRequirement | undefined): string | null => (access && "level" in access ? access.level : null);

const restOf = (entry: AnyEntry): { method: string; path: string } | null =>
  entry.rest && "path" in entry.rest ? { method: String(entry.rest.method).toUpperCase(), path: entry.rest.path } : null;

const toolOf = (entry: AnyEntry): string | null => (entry.mcp && "tool" in entry.mcp ? entry.mcp.tool : null);

/** `purgeOldNotes`, `/api/v1/notes/{noteId}/access-requests`, `demo_purge_note` as lower-case words, singular. */
function wordsOf(text: string): string[] {
  return text
    .replace(/\{[^}]*\}/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter((word) => word !== "")
    .map((word) => word.toLowerCase())
    .map((word) => (word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word));
}

const READING_VERBS = new Set(["get", "list", "count", "search", "find", "read", "load", "export", "preview", "check"]);
/** A POST is a write unless its name says otherwise; `get` is not enough (`getOrCreateNote`). */
const READING_POST_VERBS = new Set(["list", "count", "search", "find", "preview"]);

/**
 * Does the function write? Yes for `create`, for level `change` or `own`, for an effect, for
 * `humanOnly` and for PUT, PATCH and DELETE. A POST, and a function without a REST door, writes
 * unless its access is a list or level `see`, or its name begins with a reading verb.
 */
export function isWritingFunction(id: string, entry: AnyEntry): boolean {
  const { access } = entry;
  const level = levelIn(access);
  if (entry.humanOnly === true || (entry.effects ?? []).length > 0) return true;
  if (access?.kind === "create" || level === "change" || level === "own") return true;
  const method = restOf(entry)?.method;
  if (method === "GET") return false;
  if (method !== undefined && method !== "POST") return true;
  if (access?.kind === "list" || level === "see") return false;
  return !(method === "POST" ? READING_POST_VERBS : READING_VERBS).has(wordsOf(id)[0] ?? "");
}

type HumanKind = "purge" | "transfer" | "share" | "request decision";

const CHANGE_VERBS = ["set", "update", "change", "put", "patch", "write", "save", "give", "add", "remove", "grant", "revoke"];
const DECISION_VERBS = ["decide", "approve", "decline", "deny", "grant", "reject", "refuse", "accept", "answer"];

/** Which of the four kinds a function's words name (id, REST path, tool). Reading functions are none of them. */
function humanKindOf(id: string, entry: AnyEntry): HumanKind | null {
  const idWords = wordsOf(id);
  const words = new Set([...idWords, ...wordsOf(restOf(entry)?.path ?? ""), ...wordsOf(toolOf(entry) ?? "")]);
  const first = idWords[0] ?? "";
  const any = (...list: string[]) => list.some((word) => words.has(word));
  const kindOf = (): HumanKind | null => {
    if (any("purge", "erase") || (any("delete", "remove") && any("permanently", "forever")) || (any("empty") && any("trash"))) {
      return "purge";
    }
    if (any("transfer", "handover") || (any("hand") && any("over")) || (any("set", "change") && any("owner", "ownership"))) {
      return "transfer";
    }
    if (any(...DECISION_VERBS) && any("request")) return "request decision";
    if (any("share", "unshare", "sharing") || (idWords.includes("access") && CHANGE_VERBS.includes(first))) return "share";
    return null;
  };
  const reads = READING_VERBS.has(first) || (restOf(entry)?.method === "GET" && !["purge", "share", "unshare", "transfer"].includes(first));
  return reads ? null : kindOf();
}

/** Can a machine reach it, and does its scope decide about that? */
function scopesDecide(entry: AnyEntry): boolean {
  const kind = entry.access?.kind;
  if (kind === "open" || kind === "public" || kind === "service") return false;
  return restOf(entry) !== null || toolOf(entry) !== null;
}

/**
 * Rules 1, 2, 4, 5 and 7 of contract 20.2 over the manifest alone. `parityProblems` calls this when
 * it gets options; a product may also call it by itself.
 *
 * Rule 5, how a function is recognised (the contract leaves it open): EVERY function with level
 * `own` (what only the owner may do is exactly the list of human-only actions), and at any level a
 * function whose id, REST path or tool names one of the four kinds in words (`purgeNote`,
 * `/notes/{id}/transfer`, `demo_share_note`, `decideAccessRequest`). What is caught by mistake, and
 * a scheduled purge without a person, goes into `humanOnlyExempt` with its reason.
 */
export function accessManifestProblems(functions: AccessFunctions, options: AccessManifestOptions = {}): string[] {
  const problems: string[] = [];
  const registry = options.registryTypes ? new Set(options.registryTypes) : null;
  const derived = new Set(options.derivedTypes ?? []);
  const seen = new Set<string>();
  const usedHumanOnly = new Set<string>();
  const usedReadOnly = new Set<string>();
  const readingWords = [...READING_SCOPE_WORDS, ...(options.readingScopeWords ?? [])];
  const isReadingScope = (scope: string) => readingWords.includes(scope.slice(scope.lastIndexOf(":") + 1));

  for (const [id, entry] of Object.entries(functions)) {
    const { access } = entry;
    if (access === undefined) {
      if (options.requireAccess) problems.push(`(access 1) ${id} does not say what access it needs`);
    } else {
      const broken = shapeProblem(access) ?? doorProblem(access, entry);
      if (broken) {
        problems.push(`(access 1) ${id}: ${broken}`);
        continue;
      }
      const level = levelIn(access);
      if (level === "see" && access.kind !== "public") seen.add((access as { type: string }).type);
      if (registry) {
        for (const type of new Set(typesOf(access))) {
          if (!registry.has(type) && !derived.has(type)) problems.push(`(access 4) ${id}: type "${type}" is not in the access registry`);
        }
      }
      const promised = derivedProblem(access, derived);
      if (promised) problems.push(`(access 4) ${id}: ${promised}`);
    }

    const effects: readonly unknown[] = entry.effects ?? [];
    for (const effect of effects) {
      if (!EFFECTS.includes(effect)) problems.push(`(access 2) ${id}: unknown effect ${JSON.stringify(effect)}`);
    }
    if (effects.length > 0 && levelIn(access) === "see") {
      problems.push(`(access 2) ${id} has the effects ${effects.join(", ")}, but level "see" is enough to call it; it needs at least "use"`);
    }

    const kind = levelIn(access) === "own" ? "needs the owner" : humanKindOf(id, entry);
    if (kind && entry.humanOnly !== true) {
      usedHumanOnly.add(id);
      if (own(options.humanOnlyExempt, id) === undefined) {
        const why = kind === "needs the owner" ? kind : `looks like a ${kind}`;
        problems.push(`(access 5) ${id} ${why}, but is not humanOnly; set it, or exempt it with a reason`);
      }
    }

    if (isWritingFunction(id, entry) && entry.scopes.every(isReadingScope) && (entry.scopes.length > 0 || scopesDecide(entry))) {
      usedReadOnly.add(id);
      if (own(options.readOnlyExempt, id) === undefined) {
        problems.push(`(access 7) ${id} writes, but a key with [${entry.scopes.join(", ")}] may call it; it needs a writing scope`);
      }
    }
  }

  for (const type of registry ?? []) {
    if (!seen.has(type)) problems.push(`(access 4) registry type "${type}" has no function with level "see"`);
  }
  for (const type of derived) {
    if (registry?.has(type)) problems.push(`(access 4) derived type "${type}" is in the access registry; remove it from derivedTypes`);
    else if (!seen.has(type)) problems.push(`(access 4) derived type "${type}" has no function with level "see"`);
  }
  problems.push(...reasonProblems("(access 5)", "exemption", options.humanOnlyExempt, usedHumanOnly));
  problems.push(...reasonProblems("(access 7)", "exemption", options.readOnlyExempt, usedReadOnly));
  return problems;
}

/**
 * The scope test of contract 17.5: the writing functions a caller with exactly these scopes may
 * call. For a caller whose only word is `read` (or `<area>:read`) the answer must be empty, also
 * where he holds level `change`: a level never replaces a scope word.
 *
 *   expect(writingFunctionsOpenTo(FUNCTIONS, ["read"])).toEqual([]);
 *
 * `base` as for `missingScopesFor`. Functions without a machine door, public, open and
 * service-key routes are left out: no scope decides about them.
 */
export function writingFunctionsOpenTo(
  functions: AccessFunctions,
  granted: GrantedScopes,
  base: readonly string[] = BASE_SCOPES,
): string[] {
  return Object.entries(functions)
    .filter(([id, entry]) => scopesDecide(entry) && isWritingFunction(id, entry) && hasScopesFor(granted, entry, base))
    .map(([id]) => id);
}

/* ------------------------------------------------------------------------- reading source text */

type Token = ExpressToken;

/** One file as tokens, with its brackets matched. */
interface Source {
  file: string;
  text: string;
  tokens: Token[];
  /** Index of the matching bracket, for an open and for a closed one. -1 for everything else. */
  match: number[];
  /** Index of the innermost open bracket around a token, -1 at the top of the file. */
  parent: number[];
}

const PAIRS: Readonly<Record<string, string>> = { ")": "(", "]": "[", "}": "{" };

const isPunct = (token: Token | undefined, value: string): boolean => token?.kind === "punct" && token.value === value;
const wordAt = (source: Source, at: number): string | null => {
  const token = source.tokens[at];
  return token?.kind === "word" ? token.value : null;
};
const punctAt = (source: Source, at: number): string | null => {
  const token = source.tokens[at];
  return token?.kind === "punct" ? token.value : null;
};

function readSource(file: string, raw: string): Source {
  // JSX: `</div>` and `/>` would read as the start of a regular expression. Same length, so
  // positions stay right.
  const text = /\.[jt]sx$/.test(file) ? raw.replace(/<\/(?=[A-Za-z>])/g, "< ").replace(/\/>/g, " >") : raw;
  const tokens = tokenize(text);
  const match = tokens.map(() => -1);
  const parent: number[] = [];
  const open: number[] = [];
  tokens.forEach((token, at) => {
    const value = token.kind === "punct" ? token.value : "";
    if (value in PAIRS) {
      // A bracket that does not fit is skipped, so one odd line cannot swallow the rest of the file.
      const from = open.map((index) => punctAt({ tokens } as Source, index)).lastIndexOf(PAIRS[value] ?? "");
      if (from !== -1) {
        const start = open[from] as number;
        open.length = from;
        match[start] = at;
        match[at] = start;
      }
    }
    parent.push(open[open.length - 1] ?? -1);
    if (value === "(" || value === "[" || value === "{") open.push(at);
  });
  return { file, text, tokens, match, parent };
}

function lineAt(source: Source, at: number): number {
  return source.text.slice(0, source.tokens[at]?.start ?? 0).split("\n").length;
}

const place = (source: Source, at: number): string => `${source.file}:${lineAt(source, at)}`;

const CONTROL_WORDS = new Set(["if", "for", "while", "switch", "catch", "with", "return", "await", "typeof", "in", "of", "new", "void", "case", "do", "else", "yield", "throw"]);

const isArrowEnd = (source: Source, at: number): boolean => punctAt(source, at) === ">" && punctAt(source, at - 1) === "=";

/** Is the `(` at `open` the argument list of a call (or of a declaration), not a grouping one? */
function isCallParen(source: Source, open: number): boolean {
  if (punctAt(source, open) !== "(") return false;
  const word = wordAt(source, open - 1);
  if (word !== null) return !CONTROL_WORDS.has(word);
  const before = punctAt(source, open - 1);
  return before === ")" || before === "]" || (before === ">" && !isArrowEnd(source, open - 1));
}

/** Is the `{` at `open` an object literal or a list of names, not a block, a function or a class body? */
function isObjectBrace(source: Source, open: number): boolean {
  if (punctAt(source, open) !== "{") return false;
  const word = wordAt(source, open - 1);
  if (word !== null) return ["return", "default", "await", "as", "satisfies", "yield", "import", "export", "const", "let", "var", "type"].includes(word);
  return ["(", ",", ":", "=", "?", "[", "&", "|", "!", "."].includes(punctAt(source, open - 1) ?? "");
}

/** The innermost block (function body, `if`, class ...) around a token; -1 for the top of the file. */
function blockAround(source: Source, at: number): number {
  let open = source.parent[at] ?? -1;
  while (open !== -1 && (punctAt(source, open) !== "{" || isObjectBrace(source, open))) open = source.parent[open] ?? -1;
  return open;
}

const isInside = (source: Source, open: number, at: number): boolean =>
  open === -1 || (open < at && (source.match[open] === -1 || (source.match[open] as number) > at));

/** The first token of the list element, property or statement a token belongs to, at its own bracket level. */
function elementStart(source: Source, at: number): number {
  const around = source.parent[at] ?? -1;
  let index = at - 1;
  while (index > around) {
    const partner = source.match[index] ?? -1;
    if (partner !== -1 && partner < index) index = partner - 1;
    else if (punctAt(source, index) === "," || punctAt(source, index) === ";") return index + 1;
    else index -= 1;
  }
  return around + 1;
}

/** The property name a token stands under (`where` for the value of `where: …`), or null. */
function keyAround(source: Source, at: number): string | null {
  const start = elementStart(source, at);
  const token = source.tokens[start];
  if (!isPunct(source.tokens[start + 1], ":") || !token) return null;
  return token.kind === "word" || token.kind === "string" ? token.value : null;
}

const STATEMENT_WORDS = new Set(["const", "let", "var", "return", "if", "for", "while", "export", "import", "function", "async", "class", "try", "throw", "type", "interface"]);

const startsLine = (source: Source, at: number): boolean => at === 0 || lineAt(source, at) > lineAt(source, at - 1);

/** The end (exclusive) of the statement or initialiser that goes on at `from`, on its own level. */
function statementEnd(source: Source, from: number, stopAtComma: boolean): number {
  const around = source.parent[from] ?? -1;
  const limit = around === -1 ? source.tokens.length : source.match[around] === -1 ? source.tokens.length : (source.match[around] as number);
  let index = from;
  while (index < limit) {
    const value = punctAt(source, index);
    if (value === ";" || (stopAtComma && value === ",")) return index;
    if (index > from && STATEMENT_WORDS.has(wordAt(source, index) ?? "") && startsLine(source, index)) return index;
    const partner = source.match[index] ?? -1;
    index = partner > index ? partner + 1 : index + 1;
  }
  return limit;
}

/** The statement around a token, as a token range. */
function statementAround(source: Source, at: number): [number, number] {
  const block = blockAround(source, at);
  let index = at;
  while ((source.parent[index] ?? -1) !== block) index = source.parent[index] ?? -1;
  let start = index;
  while (start > block + 1) {
    const before = start - 1;
    if (punctAt(source, before) === ";") break;
    if (STATEMENT_WORDS.has(wordAt(source, start) ?? "") && startsLine(source, start)) break;
    const partner = source.match[before] ?? -1;
    if (punctAt(source, before) === "}" && startsLine(source, start)) break;
    start = partner !== -1 && partner < before ? partner : before;
  }
  return [start, statementEnd(source, index, false)];
}

/** The value range of `const name = …` as seen from `at`: the nearest declaration in scope. */
function initialiser(source: Source, name: string, at: number): [number, number] | null {
  let found: number | null = null;
  for (let index = 1; index < source.tokens.length; index += 1) {
    if (wordAt(source, index) !== name || !["const", "let", "var"].includes(wordAt(source, index - 1) ?? "")) continue;
    if (index < at ? isInside(source, blockAround(source, index), at) : found === null && blockAround(source, index) === -1) found = index;
  }
  if (found === null) return null;
  const end = statementEnd(source, found, true);
  for (let index = found + 1; index < end; index += 1) {
    const partner = source.match[index] ?? -1;
    if (partner > index) index = partner;
    else if (punctAt(source, index) === "=" && punctAt(source, index + 1) !== ">" && punctAt(source, index + 1) !== "=") return [index + 1, end];
  }
  return null;
}

/** Local names an `import` or a `require` binds: name to module and export (`*` for a namespace). */
function importsOf(source: Source): Map<string, { spec: string; name: string }> {
  const bound = new Map<string, { spec: string; name: string }>();
  source.tokens.forEach((token, at) => {
    if (token.kind !== "string") return;
    if (wordAt(source, at - 1) === "from") {
      let start = at - 1;
      while (start > 0 && wordAt(source, start) !== "import" && punctAt(source, start) !== ";" && wordAt(source, start) !== "export") start -= 1;
      if (wordAt(source, start) !== "import" || wordAt(source, start + 1) === "type") return;
      for (let index = start + 1; index < at - 1; index += 1) {
        const word = wordAt(source, index);
        const inBraces = punctAt(source, source.parent[index] ?? -1) === "{";
        if (word === null && punctAt(source, index) !== "*") continue;
        if (word === "type" && wordAt(source, index + 1) !== null && wordAt(source, index + 1) !== "as") {
          index += wordAt(source, index + 2) === "as" ? 3 : 1; // `type A`, `type A as B`: no value
          continue;
        }
        const renamed = wordAt(source, index + 1) === "as" ? wordAt(source, index + 2) : null;
        bound.set(renamed ?? word ?? "", { spec: token.value, name: word === null ? "*" : inBraces ? word : "default" });
        if (renamed !== null) index += 2;
      }
    } else if (punctAt(source, at - 1) === "(" && wordAt(source, at - 2) === "require" && punctAt(source, at - 3) === "=") {
      const before = wordAt(source, at - 4);
      if (before !== null) bound.set(before, { spec: token.value, name: "*" });
      const open = source.match[at - 4] ?? -1;
      if (punctAt(source, at - 4) !== "}" || open === -1) return;
      for (let index = open + 1; index < at - 4; index += 1) {
        const word = wordAt(source, index);
        if (word === null) continue;
        const renamed = punctAt(source, index + 1) === ":" ? wordAt(source, index + 2) : null;
        bound.set(renamed ?? word, { spec: token.value, name: word });
        if (renamed !== null) index += 2;
      }
    }
  });
  return bound;
}

interface Declaration {
  name: string;
  start: number;
  end: number;
}

/** The body of the function or class declared at `at`: the `}` that ends it. */
function bodyEnd(source: Source, at: number): number {
  for (let index = at; index < source.tokens.length; index += 1) {
    const partner = source.match[index] ?? -1;
    if (partner <= index) continue;
    // `(): { a: string } | null {`: a type in braces is followed by more of the type, or by the body.
    const isBody = punctAt(source, index) === "{" && !["{", "|", "&", ">", "[", ",", ")"].includes(punctAt(source, partner + 1) ?? "");
    if (isBody) return partner;
    index = partner;
  }
  return source.tokens.length - 1;
}

/** Functions, classes and variables declared at the top of a file (`exports.x = …` included). */
function declarationsOf(source: Source): Declaration[] {
  const out: Declaration[] = [];
  for (let at = 0; at < source.tokens.length; at += 1) {
    if (source.parent[at] !== -1) continue;
    const word = wordAt(source, at);
    if (word === "function" || word === "class") {
      const named = punctAt(source, at + 1) === "*" ? at + 2 : at + 1;
      const end = bodyEnd(source, named);
      out.push({ name: wordAt(source, named) ?? "default", start: at, end });
      at = end;
    } else if ((word === "const" || word === "let" || word === "var") && wordAt(source, at + 1) !== null) {
      const end = statementEnd(source, at + 1, false);
      out.push({ name: wordAt(source, at + 1) as string, start: at, end });
      at = end - 1;
    } else if (word === "exports" && punctAt(source, at + 1) === "." && punctAt(source, at + 3) === "=") {
      const end = statementEnd(source, at + 4, false);
      out.push({ name: wordAt(source, at + 2) ?? "default", start: at, end });
      at = end - 1;
    }
  }
  return out;
}

/** The top-level declaration a token stands in. `(module)` for code outside of all of them. */
function functionAround(declarations: readonly Declaration[], at: number): string {
  return declarations.find((declaration) => declaration.start <= at && at <= declaration.end)?.name ?? "(module)";
}

/* --------------------------------------------------------------------- which files are scanned */

export interface AccessScanOptions {
  files: SourceFiles;
  /** Folders of the product's own source. Default `["src"]`. */
  dirs?: readonly string[];
  /** Default: JavaScript and TypeScript, without declarations and without test files. */
  sourceFile?: RegExp;
  /**
   * Folders the product does not write itself: its copies of beyondles-shared. Default the Labs'
   * `src/lib/platform-client`, `src/lib/doors`, `src/components/share`. A product with other
   * folders names all of them.
   */
  sharedDirs?: readonly string[];
}

export const ACCESS_SHARED_DIRS: readonly string[] = ["src/lib/platform-client", "src/lib/doors", "src/components/share"];

const SOURCE_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const NO_PRODUCT_CODE = /\.d\.[mc]?ts$|\.(?:test|spec)\.[a-z]+$|(?:^|\/)(?:tests?|__tests__|node_modules)\//;

const isBelow = (dirs: readonly string[], file: string): boolean =>
  dirs.some((dir) => file === joinPath(dir) || file.startsWith(`${joinPath(dir)}/`));

function sourceNames(options: AccessScanOptions): string[] {
  const wanted = options.sourceFile ?? SOURCE_FILE;
  return (options.dirs ?? ["src"])
    .flatMap((dir) => options.files.list(dir).map((name) => joinPath(dir, name)))
    .filter((name) => wanted.test(name) && !NO_PRODUCT_CODE.test(name));
}

/** The product's own files as tokens. An empty scan is a problem: a moved folder must not look clean. */
function scan(options: AccessScanOptions, label: string, problems: string[]): Source[] {
  const shared = options.sharedDirs ?? ACCESS_SHARED_DIRS;
  const names = sourceNames(options).filter((name) => !isBelow(shared, name));
  if (names.length === 0) problems.push(`${label} no source files in ${(options.dirs ?? ["src"]).join(", ")}; nothing was checked`);
  return names.map((name) => readSource(name, options.files.read(name)));
}

/* --------------------------------------------------------------------------- rule 3: the routes */

/** One handler of a route file. `method` is `null` when the file has none this reader can see. */
export interface AccessRoute {
  method: string | null;
  path: string;
  /** Where it was found, for the message. */
  file?: string;
}

const ROUTE_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];

/**
 * Every handler of every route file below `apiDir` (default `src/app/api`), in all the ways Next.js
 * takes one: `export function GET`, `export const GET = …`, `export const { GET, POST } = …`,
 * `export { handler as GET }`. A file with none of them comes back with `method: null`.
 */
export function readAccessRoutes(options: { files: SourceFiles; appDir?: string; apiDir?: string; routeFile?: RegExp }): AccessRoute[] {
  const appDir = joinPath(options.appDir ?? "src/app");
  const apiDir = joinPath(options.apiDir ?? "src/app/api");
  if (apiDir !== appDir && !apiDir.startsWith(`${appDir}/`)) throw new Error(`${apiDir} is not inside ${appDir}`);
  const routeFile = options.routeFile ?? /^route\.(?:ts|tsx|js|mjs)$/;
  return options.files
    .list(apiDir)
    .map((name) => joinPath(apiDir, name))
    .filter((file) => routeFile.test(basenameOf(file)))
    .flatMap((file) => {
      const source = readSource(file, options.files.read(file));
      const path = pagePathOf(dirnameOf(file).slice(appDir.length + 1)).replace(/\[([^\]]+)\]/g, "{$1}");
      const methods = new Set<string>();
      source.tokens.forEach((_, at) => {
        if (source.parent[at] !== -1 || wordAt(source, at) !== "export") return;
        let next = at + 1;
        if (wordAt(source, next) === "async") next += 1;
        const word = wordAt(source, next);
        if (word === "function" || word === "const" || word === "let" || word === "var") next += 1;
        if (wordAt(source, next) !== null) methods.add(wordAt(source, next) as string);
        if (punctAt(source, next) !== "{") return;
        // `{ GET, handler as POST }`, `{ GET: get }`: the last word of an element is the exported name.
        for (let index = next + 1; index < (source.match[next] ?? next); index += 1) {
          if (punctAt(source, index + 1) === "," || punctAt(source, index + 1) === "}") methods.add(wordAt(source, index) ?? "");
        }
      });
      const found = ROUTE_METHODS.filter((method) => methods.has(method));
      return (found.length > 0 ? found : [null]).map((method) => ({ method, path, file }));
    });
}

/**
 * Rule 3: every route belongs to a function of the manifest, or stands in the product's
 * `src/server/access-exclusions.ts` with a reason. Per handler, not per file: a POST added next to
 * a known GET is found. Keys of `exclusions`: `"POST /api/webhooks/mail"`, or `"/api/health"` for
 * every method of that address. `HEAD` belongs to the function of its `GET`.
 *
 * Next.js: `routes: readAccessRoutes({ files })`. Express: `routes: readExpressRoutes(…).routes`.
 */
export function accessRouteProblems(input: {
  functions: AccessFunctions;
  routes: readonly AccessRoute[];
  exclusions: ReasonList;
}): string[] {
  const known = new Set(
    Object.values(input.functions).flatMap((entry) => {
      const rest = restOf(entry);
      return rest ? [`${rest.method} ${rest.path}`] : [];
    }),
  );
  const used = new Set<string>();
  const problems: string[] = [];
  if (input.routes.length === 0) problems.push("(access 3) no routes were found; nothing was checked");
  for (const route of input.routes) {
    const method = route.method?.toUpperCase() ?? null;
    const key = method === null ? route.path : `${method} ${route.path}`;
    if (method !== null && known.has(method === "HEAD" ? `GET ${route.path}` : key)) continue;
    const excluded = [key, route.path].find((name) => own(input.exclusions, name) !== undefined);
    if (excluded !== undefined) {
      used.add(excluded);
      continue;
    }
    const where = route.file ? ` (${route.file})` : "";
    problems.push(
      method === null
        ? `(access 3) route file ${route.path}${where} has no handler this check can read; export it by name or exclude it with a reason`
        : `(access 3) route ${key}${where} belongs to no function and is not excluded with a reason`,
    );
  }
  return [...problems, ...reasonProblems("(access 3)", "exclusion", input.exclusions, used)];
}

/* ------------------------------------------------------------------------- rule 6: the effects */

/** A module of the product that costs money or reaches outside. */
export interface OutwardDoor {
  /** For the message: "the AI door". */
  name: string;
  effect: FunctionEffect;
  /** Paths without extension (`src/lib/platform/llm`), or package names. */
  modules: readonly string[];
  /** Exports of these modules that do neither (a constant, a formatter). */
  harmless?: readonly string[];
}

export interface AccessEffectOptions extends AccessScanOptions {
  /** Default `src/server/services`: a function lives in `<servicesDir>/…/<service>.ts` under its id. */
  servicesDir?: string;
  /** The product's AI door, mail sender, connections door and notification door. */
  doors: readonly OutwardDoor[];
  /** Functions that reach a door and still have no such effect, by id. */
  exclusions?: ReasonList;
  /** Import prefixes. Default `{ "@/": "src/" }`. */
  aliases?: Readonly<Record<string, string>>;
}

const withoutExtension = (path: string): string => path.replace(/\.(?:d\.)?[cm]?[jt]sx?$/, "").replace(/\/index$/, "");

/**
 * Rule 6: a function whose code reaches a door that costs money or acts outside says so in
 * `effects`. Static: from the service function through the names it uses, also through helpers in
 * the same file and in other files of the product, to the modules named in `doors`.
 */
export function accessEffectProblems(functions: AccessFunctions, options: AccessEffectOptions): string[] {
  const problems: string[] = [];
  const names = sourceNames(options);
  const byPath = new Map(names.map((name) => [withoutExtension(name), name]));
  const aliases = Object.entries(options.aliases ?? { "@/": "src/" });
  const sources = new Map<string, { source: Source; imports: ReturnType<typeof importsOf>; declarations: Declaration[] }>();
  const servicesDir = joinPath(options.servicesDir ?? "src/server/services");
  const used = new Set<string>();

  const load = (name: string) => {
    let entry = sources.get(name);
    if (!entry) {
      const source = readSource(name, options.files.read(name));
      entry = { source, imports: importsOf(source), declarations: declarationsOf(source) };
      sources.set(name, entry);
    }
    return entry;
  };

  const resolve = (spec: string, from: string): string => {
    const alias = aliases.find(([prefix]) => spec.startsWith(prefix));
    if (alias) return withoutExtension(joinPath(alias[1] + spec.slice(alias[0].length)));
    if (!spec.startsWith(".")) return spec;
    const parts: string[] = [];
    for (const part of joinPath(dirnameOf(from), spec).split("/")) {
      if (part === "..") parts.pop();
      else parts.push(part);
    }
    return withoutExtension(parts.join("/"));
  };

  const doorsOf = (module: string, name: string): OutwardDoor[] =>
    options.doors.filter((door) => door.modules.some((path) => withoutExtension(path) === module) && !door.harmless?.includes(name));

  /** Every door the export or declaration `name` of `file` reaches. */
  const reach = (file: string, name: string, visited: Set<string>): Set<OutwardDoor> => {
    const found = new Set<OutwardDoor>();
    if (visited.has(`${file}#${name}`)) return found;
    visited.add(`${file}#${name}`);
    const { source, imports, declarations } = load(file);

    const follow = (spec: string, wanted: string) => {
      const module = resolve(spec, file);
      const direct = doorsOf(module, wanted);
      direct.forEach((door) => found.add(door));
      const next = byPath.get(module);
      if (direct.length === 0 && next && !options.doors.some((door) => door.modules.some((path) => withoutExtension(path) === module))) {
        reach(next, wanted, visited).forEach((door) => found.add(door));
      }
    };

    const ranges = declarations.filter((declaration) => name === "*" || declaration.name === name);
    for (const { start, end } of ranges) {
      for (let at = start; at <= end; at += 1) {
        const token = source.tokens[at];
        // `await import("…")`, `require("…")` inside a function
        if (token?.kind === "string" && punctAt(source, at - 1) === "(" && ["import", "require"].includes(wordAt(source, at - 2) ?? "")) {
          follow(token.value, "*");
        }
        const word = wordAt(source, at);
        if (word === null || word === name || punctAt(source, at - 1) === ".") {
          if (punctAt(source, at - 2) !== "." || word === null || word === name) continue; // `...name` is a use
        }
        const bound = imports.get(word);
        if (bound) follow(bound.spec, bound.name === "*" ? (punctAt(source, at + 1) === "." ? (wordAt(source, at + 2) ?? "*") : "*") : bound.name);
        else if (declarations.some((declaration) => declaration.name === word)) reach(file, word, visited).forEach((door) => found.add(door));
      }
    }

    // `export { a as b }`, `export { a } from "…"`, `export * from "…"`
    source.tokens.forEach((_, at) => {
      if (source.parent[at] !== -1 || wordAt(source, at) !== "export" || !["{", "*"].includes(punctAt(source, at + 1) ?? "")) return;
      const close = punctAt(source, at + 1) === "{" ? (source.match[at + 1] ?? at + 1) : at + 1;
      const from = wordAt(source, close + 1) === "from" ? source.tokens[close + 2] : undefined;
      const spec = from?.kind === "string" ? from.value : null;
      if (close === at + 1) {
        if (spec !== null && ranges.length === 0) follow(spec, name);
        return;
      }
      for (let index = at + 2; index < close; index += 1) {
        const local = wordAt(source, index);
        const renamed = wordAt(source, index + 1) === "as" ? wordAt(source, index + 2) : null;
        if (local === null) continue;
        if ((renamed ?? local) === name && (spec !== null || renamed !== null)) {
          if (spec !== null) follow(spec, local);
          else if (imports.has(local)) follow(imports.get(local)?.spec ?? "", imports.get(local)?.name ?? "*");
          else reach(file, local, visited).forEach((door) => found.add(door));
        }
        if (renamed !== null) index += 2;
      }
    });
    return found;
  };

  const exportedNames = (file: string): Set<string> => {
    const { source, declarations } = load(file);
    const out = new Set(declarations.map((declaration) => declaration.name));
    source.tokens.forEach((_, at) => {
      if (source.parent[at] !== -1 || wordAt(source, at) !== "export" || punctAt(source, at + 1) !== "{") return;
      for (let index = at + 2; index < (source.match[at + 1] ?? at); index += 1) out.add(wordAt(source, index) ?? "");
    });
    return out;
  };

  for (const [id, entry] of Object.entries(functions)) {
    const file = names.find((name) => isBelow([servicesDir], name) && withoutExtension(basenameOf(name)) === entry.service);
    if (!file) {
      problems.push(`(access 6) ${id}: no service file "${entry.service}" in ${servicesDir}; its effects were not checked`);
      continue;
    }
    if (!exportedNames(file).has(id)) {
      problems.push(`(access 6) ${id} was not found in ${file}; its effects were not checked`);
      continue;
    }
    const missing = [...reach(file, id, new Set())].filter((door) => !(entry.effects ?? []).includes(door.effect));
    if (missing.length === 0) continue;
    used.add(id);
    if (own(options.exclusions, id) !== undefined) continue;
    for (const door of missing) problems.push(`(access 6) ${id} calls ${door.name}, but its effects do not name "${door.effect}"`);
  }
  return [...problems, ...reasonProblems("(access 6)", "exclusion", options.exclusions, used)];
}

/* ------------------------------------------------------------------------ rule 8: the caller's mode */

/**
 * Rule 8: every call of `principalsOf` writes its `mode` down, and `"session"` only in the product's
 * session helper. Whatever cannot be read off the call (a variable, a spread, another name for the
 * function) counts as wrong: a caller taken for a present person may share and purge.
 */
export function principalsModeProblems(options: AccessScanOptions & { sessionHelpers: readonly string[] }): string[] {
  const problems: string[] = [];
  const helpers = options.sessionHelpers.map((file) => joinPath(file));
  const seen = new Set<string>();
  for (const source of scan(options, "(access 8)", problems)) {
    seen.add(source.file);
    source.tokens.forEach((_, at) => {
      if (wordAt(source, at) !== "principalsOf") return;
      const [start] = statementAround(source, at);
      // `import { principalsOf }`, `export { principalsOf }`, `const { principalsOf } = require(…)`
      const brace = source.parent[at] ?? -1;
      const inList = punctAt(source, brace) === "{" && elementStart(source, at) === at;
      const declares = inList && (["import", "export"].includes(wordAt(source, start) ?? "") || punctAt(source, (source.match[brace] ?? -1) + 1) === "=");
      if (declares) {
        if (wordAt(source, at + 1) === "as" || punctAt(source, at + 1) === ":") {
          problems.push(`(access 8) ${place(source, at)}: principalsOf gets another name here; its calls cannot be checked`);
        }
        return;
      }
      if (punctAt(source, at + 1) !== "(") {
        problems.push(`(access 8) ${place(source, at)}: principalsOf is passed on instead of called; its mode cannot be checked`);
        return;
      }
      const close = source.match[at + 1] ?? -1;
      let mode: Token | undefined;
      let written = false;
      for (let index = at + 2; index < close; index += 1) {
        const around = source.parent[index] ?? -1;
        if (punctAt(source, around) !== "{" || source.parent[around] !== at + 1 || elementStart(source, index) !== index) continue;
        if (wordAt(source, index) === "mode" || (source.tokens[index]?.kind === "string" && (source.tokens[index] as { value: string }).value === "mode")) {
          written = true;
          const ends = [",", "}"].includes(punctAt(source, index + 3) ?? "");
          mode = punctAt(source, index + 1) === ":" && ends ? source.tokens[index + 2] : undefined;
        } else if (written && punctAt(source, index) === ".") {
          mode = undefined; // a spread after `mode` may overwrite it
        }
      }
      if (!written) {
        problems.push(`(access 8) ${place(source, at)}: principalsOf is called without a mode`);
        return;
      }
      const value = mode?.kind === "string" ? mode.value : null;
      if (value === "key" || value === "token") return;
      if (value === null) problems.push(`(access 8) ${place(source, at)}: the mode of principalsOf must be written at the call as "session", "key" or "token"`);
      else if (value !== "session") problems.push(`(access 8) ${place(source, at)}: principalsOf has the unknown mode "${value}"`);
      else if (!helpers.includes(source.file)) problems.push(`(access 8) ${place(source, at)}: principalsOf with mode "session" outside the session helper`);
    });
  }
  for (const helper of helpers) if (!seen.has(helper)) problems.push(`(access 8) session helper ${helper} does not exist`);
  return problems;
}

/* ------------------------------------------------------------------ guard: writes to access fields */

/** Only `writeAccess` and `reconcileAccess` of the shared code write these (contract 6.6). */
const ACCESS_FIELDS = new Set(["accessKeys", "access_keys", "managedBy", "managed_by", "deletedAt", "deleted_at"]);
const ACCESS_TABLES = new Set(["accessEntry", "accessEntries", "access_entries", "accessBlocked", "access_blocked"]);
const WRITE_METHODS = new Set(["create", "createMany", "createManyAndReturn", "update", "updateMany", "updateManyAndReturn", "upsert", "delete", "deleteMany"]);
const READ_KEYS = new Set(["where", "select", "include", "omit", "orderBy", "having", "by", "distinct", "cursor"]);

/** A string token's text; a template with its `${}` parts left out. */
const sqlText = (token: Token | undefined): string | null =>
  token?.kind === "string" || token?.kind === "template" ? token.value : null;

const SQL_NAME = String.raw`(?:"?(?:\w+|\$\{…\})"?\s*\.\s*)?"?`;
const SQL_TABLE_WRITE = new RegExp(String.raw`\b(?:insert\s+into|merge\s+into|delete\s+from|truncate(?:\s+table)?|update)\s+(?:only\s+)?${SQL_NAME}(access_entries|access_blocked)\b`, "i");
const SQL_SET = /\bupdate\b[^;]*?\bset\b((?:(?!\bwhere\b)[^;])*)/gi;
const SQL_INSERT_COLUMNS = /\binsert\s+into\s+[^\s(]+\s*\(([^)]*)\)/gi;

function sqlWrites(text: string): string | null {
  const table = SQL_TABLE_WRITE.exec(text);
  if (table) return table[1] as string;
  for (const [, assignments = ""] of text.matchAll(SQL_SET)) {
    for (const [, column = ""] of assignments.matchAll(/(?:^|[\s,(."])(\w+)"?\s*=/g)) if (ACCESS_FIELDS.has(column)) return column;
  }
  for (const [, columns = ""] of text.matchAll(SQL_INSERT_COLUMNS)) {
    for (const column of columns.split(/[\s,"]+/)) if (ACCESS_FIELDS.has(column)) return column;
  }
  return null;
}

/** Is the brace at `open` the body of an `interface` or of a `type X = {`? */
function isTypeBrace(source: Source, open: number): boolean {
  if (punctAt(source, open - 1) === "=" && wordAt(source, open - 3) === "type") return true;
  for (let at = open - 1; at >= 0 && at > open - 20; at -= 1) {
    if (wordAt(source, at) === "interface") return true;
    if ([";", "}", ")", "="].includes(punctAt(source, at) ?? "")) return false;
  }
  return false;
}

/**
 * Does the object a token stands in end up as the data of a database write? Walks outwards: under
 * `where` or `select` it is read; inside `.update(`, `.create(` and the like it is written; an
 * object kept in a variable is followed to where that variable is used.
 */
function reachesWrite(source: Source, at: number, depth = 0): boolean {
  let index = at;
  for (;;) {
    const open = source.parent[index] ?? -1;
    if (open === -1 || (punctAt(source, open) === "{" && !isObjectBrace(source, open))) break;
    if (punctAt(source, open) === "{") {
      if (isTypeBrace(source, open)) return false;
      // `where: x`, or the shorthand `where`
      const start = elementStart(source, index);
      const key = start === index ? (punctAt(source, index + 1) === ":" ? null : wordAt(source, index)) : keyAround(source, index);
      if (key !== null && READ_KEYS.has(key)) return false;
    } else if (isCallParen(source, open) && punctAt(source, open - 2) === "." && WRITE_METHODS.has(wordAt(source, open - 1) ?? "")) {
      return true;
    }
    index = open;
  }
  if (depth > 3) return false;
  // `const data = { deletedAt }`, `const data: NoteData = { … }`: follow the name.
  const [start, end] = statementAround(source, at);
  const name = ["const", "let", "var"].includes(wordAt(source, start) ?? "") ? wordAt(source, start + 1) : null;
  if (name === null || index <= start + 1) return false;
  return source.tokens.some(
    (_, use) =>
      use > end &&
      wordAt(source, use) === name &&
      (punctAt(source, use - 1) !== "." || punctAt(source, use - 2) === ".") &&
      isInside(source, blockAround(source, start), use) &&
      // The name must stand as a value or as the whole property, not as another object's key.
      !(punctAt(source, use + 1) === ":" && elementStart(source, use) === use) &&
      reachesWrite(source, use, depth + 1),
  );
}

/**
 * Guard of contract 6.6: nothing outside the shared folder and the migration scripts writes the
 * access fields (`accessKeys`, `managedBy`, `deletedAt`) or the tables `access_entries` and
 * `access_blocked`: not through Prisma, not by assignment, not in SQL. Reading them in a filter is
 * no write.
 */
export function accessWriteProblems(options: AccessScanOptions & { migrationScripts?: readonly string[] }): string[] {
  const problems: string[] = [];
  const migrations = (options.migrationScripts ?? []).map((file) => joinPath(file));
  for (const source of scan(options, "(guard write)", problems)) {
    if (migrations.includes(source.file)) continue;
    const report = (at: number, what: string) =>
      problems.push(`(guard write) ${place(source, at)}: writes ${what}; only writeAccess and reconcileAccess of the shared code do that`);
    source.tokens.forEach((token, at) => {
      const text = sqlText(token);
      const written = text === null ? null : sqlWrites(text);
      if (written !== null) {
        report(at, `${written} in SQL`);
        return;
      }
      const name = token.kind === "word" || token.kind === "string" ? token.value : "";
      const isField = ACCESS_FIELDS.has(name);
      if (!isField && !ACCESS_TABLES.has(name)) return;
      const member = punctAt(source, at - 1) === "." && punctAt(source, at - 2) !== ".";
      const indexed = token.kind === "string" && punctAt(source, at - 1) === "[" && punctAt(source, at + 1) === "]";
      if (!isField && member && punctAt(source, at + 1) === "." && WRITE_METHODS.has(wordAt(source, at + 2) ?? "")) {
        report(at, name);
        return;
      }
      const after = indexed ? at + 2 : at + 1;
      const isObjectKey = !member && punctAt(source, source.parent[indexed ? at - 1 : at] ?? -1) === "{" && elementStart(source, indexed ? at - 1 : at) === (indexed ? at - 1 : at);
      if (isField && (member || (indexed && !isObjectKey))) {
        // `row.deletedAt = x`, `??=`, not `==`, not `=>`
        const operator = ["?", "|", "&"].includes(punctAt(source, after) ?? "") && punctAt(source, after + 1) === punctAt(source, after) ? after + 2 : after;
        if (punctAt(source, operator) === "=" && !["=", ">"].includes(punctAt(source, operator + 1) ?? "")) report(at, name);
        return;
      }
      const isProperty = isObjectKey && (punctAt(source, after) === ":" || (token.kind === "word" && [",", "}"].includes(punctAt(source, after) ?? "")));
      if (isProperty && reachesWrite(source, indexed ? at - 1 : at)) report(at, name);
    });
  }
  return problems;
}

/* ------------------------------------------------------------------------ guard: ...whereAccess( */

/** Is the call at `at` part of the expression that starts at `from` itself, not an argument of another call? */
function standsFree(source: Source, at: number, from: number): boolean {
  for (let open = source.parent[at] ?? -1; open >= from; open = source.parent[open] ?? -1) {
    if (punctAt(source, open) !== "(" || isCallParen(source, open)) return false;
  }
  return true;
}

/**
 * Guard of contract 9.3: `whereAccess(…)` is never spread. Its `AND` would be overwritten by the
 * next `AND` of the same object, and with it the whole rule. Found directly, in a condition
 * (`...(x ? whereAccess(…) : {})`), through a variable, and as an argument of `Object.assign`.
 */
export function whereAccessSpreadProblems(options: AccessScanOptions): string[] {
  const problems: string[] = [];
  for (const source of scan(options, "(guard spread)", problems)) {
    const report = (at: number) =>
      problems.push(`(guard spread) ${place(source, at)}: whereAccess is spread; write { AND: [whereAccess(…), filter] }`);
    const isCall = (at: number) => wordAt(source, at) === "whereAccess" && punctAt(source, at + 1) === "(";
    source.tokens.forEach((_, at) => {
      if (punctAt(source, at) === "." && punctAt(source, at + 1) === "." && punctAt(source, at + 2) === "." && punctAt(source, at - 1) !== ".") {
        const from = at + 3;
        const end = statementEnd(source, from, true);
        for (let index = from; index < end; index += 1) {
          if (!standsFree(source, index, from)) continue;
          if (isCall(index)) return report(index);
          const word = wordAt(source, index);
          if (word === null || (index > from && punctAt(source, index - 1) === ".") || ["(", "."].includes(punctAt(source, index + 1) ?? "")) continue;
          const value = initialiser(source, word, index);
          if (!value) continue;
          for (let inner = value[0]; inner < value[1]; inner += 1) {
            if (isCall(inner) && standsFree(source, inner, value[0])) return report(index);
          }
        }
      }
      const open = source.parent[at] ?? -1;
      if (isCall(at) && wordAt(source, open - 1) === "assign" && wordAt(source, open - 3) === "Object") report(at);
    });
  }
  return problems;
}

/* ------------------------------------------------------------------------- guard: unfiltered queries */

/** A type of the access registry as the database knows it. */
export interface RegistryTable {
  type: string;
  /** SQL name: `notes`. */
  table: string;
  /** Prisma client member: `note`. `null` when the product reaches the table through SQL only. */
  model: string | null;
}

export interface UnfilteredAccessOptions extends AccessScanOptions {
  tables: readonly RegistryTable[];
  /**
   * The content of the product's `src/server/access-unfiltered.ts`: `"<file>#<function>"` to the
   * reason. The function is the declaration at the top of the file; `(module)` for code outside.
   */
  allowed: ReasonList;
  /**
   * Only for a product without any type: why nothing in it has an access list, in at least 10
   * characters. Refused when `tables` is not empty, so it never switches the guard off.
   */
  noTables?: string;
}

/** An empty registry is a mistake, unless the product says in writing that it has no list. */
function emptyRegistryProblem({ tables, noTables }: UnfilteredAccessOptions): string | null {
  if (noTables !== undefined && tables.length > 0) return `noTables says that there is no table, but the registry has ${tables.length}; remove it`;
  if (tables.length > 0) return null;
  if (noTables === undefined) return "the registry has no tables; nothing was checked";
  return goodReason(noTables) ? null : `noTables: the reason needs at least ${ACCESS_REASON_MIN_LENGTH} characters`;
}

const QUERY_METHODS = new Set([
  "findMany", "findFirst", "findFirstOrThrow", "findUnique", "findUniqueOrThrow", "count", "aggregate", "groupBy",
  "update", "updateMany", "updateManyAndReturn", "upsert", "delete", "deleteMany",
]);
/** Under these keys a condition widens or turns round instead of narrowing. */
const WIDENING_KEYS = new Set(["OR", "NOT", "none", "isNot"]);

/** `x ? …`, `x && …`, `x || …` between `from` and `to` on one level: what follows holds only sometimes. */
function isConditional(source: Source, from: number, to: number): boolean {
  for (let at = from; at < to; at += 1) {
    const partner = source.match[at] ?? -1;
    if (partner > at) at = partner;
    else if (["?", "&", "|"].includes(punctAt(source, at) ?? "") && punctAt(source, at + 1) !== ".") return true;
  }
  return false;
}

/** Does an SQL text read or change this table? Prose is told apart: capitals, or a complete statement. */
function sqlQueries(text: string, table: string): boolean {
  const name = `(?:only\\s+)?${SQL_NAME}${table.replace(/[^\w]/g, "\\$&")}"?(?![\\w])`;
  if (new RegExp(`\\b(?:FROM|JOIN|UPDATE)\\s+${name}`).test(text)) return true;
  if (!/(?:^|\()\s*(?:select|with|insert|delete|update|explain)\b/i.test(text)) return false;
  return new RegExp(`\\bselect\\b[^;]*\\b(?:from|join)\\s+${name}|\\bdelete\\s+from\\s+${name}|\\bupdate\\s+${name}[^;]*\\bset\\b`, "i").test(text);
}

/**
 * Guard of contract 20.4: every query on a registry table has `whereAccess` in its `where`,
 * `sqlAccess` in its statement, or a `levelOf` (`levelOnAll`, `levelOfDerived`, `canDerived`, `can` of the access lists) before
 * it in the same block or an outer one. Everything else stands in `allowed` with a reason.
 *
 * `where` may name a variable of the same file. What does not count: `OR: [whereAccess(…), …]`, a
 * condition (`isAdmin ? {} : whereAccess(…)`), a `whereAccess` inside another query or an
 * `include`. Creating a row is no query.
 */
export function unfilteredAccessProblems(options: UnfilteredAccessOptions): string[] {
  const problems: string[] = [];
  const used = new Set<string>();
  const empty = emptyRegistryProblem(options);
  if (empty !== null) problems.push(`(guard unfiltered) ${empty}`);

  for (const source of scan(options, "(guard unfiltered)", problems)) {
    const declarations = declarationsOf(source);
    const imports = importsOf(source);
    const isCall = (at: number, name: string) => wordAt(source, at) === name && punctAt(source, at + 1) === "(";
    /** Local functions that return a filter: called inside a `where` they count. */
    const helpers = new Set(
      declarations.filter(({ start, end }) => source.tokens.slice(start, end).some((_, i) => isCall(start + i, "whereAccess"))).map(({ name }) => name),
    );

    /** Does the value between `from` and `end` narrow by the rule? */
    const filters = (from: number, end: number, depth = 0): boolean => {
      for (let at = from; at < end; at += 1) {
        const word = wordAt(source, at);
        if (word === null) continue;
        let open = source.parent[at] ?? -1;
        let index = at;
        let narrows = true;
        while (narrows) {
          if (isConditional(source, Math.max(from, elementStart(source, index)), index)) narrows = false;
          if (open < from) break;
          if (isCallParen(source, open)) narrows = false;
          else if (punctAt(source, open) === "{" && WIDENING_KEYS.has(keyAround(source, index) ?? "")) narrows = false;
          index = open;
          open = source.parent[open] ?? -1;
        }
        if (!narrows) continue;
        if (isCall(at, "whereAccess")) return true;
        if (punctAt(source, at - 1) === "." || (punctAt(source, at + 1) === ":" && elementStart(source, at) === at)) continue;
        if (punctAt(source, at + 1) === "(") {
          if (helpers.has(word)) return true;
          continue;
        }
        const value = depth < 4 ? initialiser(source, word, at) : null;
        if (value && filters(value[0], value[1], depth + 1)) return true;
      }
      return false;
    };

    /** The `where` of a query's argument object, also when that object is a variable. */
    const whereFilters = (from: number, end: number, depth = 0): boolean => {
      const word = wordAt(source, from);
      if (word !== null && from + 1 >= end) {
        const value = depth < 4 ? initialiser(source, word, from) : null;
        return value !== null && whereFilters(value[0], value[1], depth + 1);
      }
      if (punctAt(source, from) !== "{") return false;
      const close = source.match[from] ?? end;
      for (let at = from + 1; at < close; at += 1) {
        if (source.parent[at] !== from || wordAt(source, at) !== "where" || elementStart(source, at) !== at) continue;
        if (punctAt(source, at + 1) !== ":") return filters(at, at + 1);
        return filters(at + 2, statementEnd(source, at + 2, true));
      }
      return false;
    };

    const checkedBefore = (at: number): boolean =>
      source.tokens.some((_, before) => {
        if (before >= at) return false;
        const rule =
          isCall(before, "levelOf") ||
          isCall(before, "levelOnAll") ||
          isCall(before, "levelOfDerived") ||
          isCall(before, "canDerived") ||
          (isCall(before, "can") && (imports.get("can")?.spec ?? "").includes("access-list"));
        const declared = wordAt(source, before - 1) === "function";
        return rule && !declared && isInside(source, blockAround(source, before), at);
      });

    const sqlFiltered = (at: number): boolean => {
      const [start, end] = statementAround(source, at);
      for (let index = start; index < end; index += 1) {
        if (isCall(index, "sqlAccess")) return true;
        const word = wordAt(source, index);
        if (word === null || index === start + 1 || punctAt(source, index - 1) === ".") continue;
        const value = initialiser(source, word, index);
        if (value && value[0] !== start && source.tokens.slice(value[0], value[1]).some((_, i) => isCall(value[0] + i, "sqlAccess"))) return true;
      }
      return false;
    };

    const report = (at: number, table: RegistryTable) => {
      const key = `${source.file}#${functionAround(declarations, at)}`;
      used.add(key);
      if (own(options.allowed, key) !== undefined) return;
      problems.push(
        `(guard unfiltered) ${place(source, at)}: ${functionAround(declarations, at)} queries ${table.table} without whereAccess, sqlAccess or a levelOf before it; filter it, or list "${key}" with a reason`,
      );
    };

    source.tokens.forEach((token, at) => {
      const text = sqlText(token);
      if (text !== null) {
        for (const table of options.tables) {
          if (sqlQueries(text, table.table) && !sqlFiltered(at) && !checkedBefore(at)) report(at, table);
        }
        return;
      }
      const table = options.tables.find((entry) => entry.model !== null && entry.model === wordAt(source, at));
      if (!table || punctAt(source, at - 1) !== "." || punctAt(source, at + 1) !== "." || !QUERY_METHODS.has(wordAt(source, at + 2) ?? "")) return;
      let open = at + 3;
      while (open < source.tokens.length && punctAt(source, at + 3) === "<" && punctAt(source, open) !== "(") open += 1;
      if (punctAt(source, open) !== "(") return;
      const close = source.match[open] ?? open;
      if (!whereFilters(open + 1, statementEnd(source, Math.min(open + 1, close), true)) && !checkedBefore(at)) report(at, table);
    });
  }
  return [...problems, ...reasonProblems("(guard unfiltered)", "allow list entry", options.allowed, used)];
}
