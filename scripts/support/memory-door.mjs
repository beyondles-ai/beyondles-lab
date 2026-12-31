/**
 * The memory door rule (card #377, docs/FRAME.md 4a): every Lab carries the
 * shared Brain client and says, per function, what it does with The Brain.
 *
 * Used by `npm run check:frame` (block 14) and by
 * tests/unit/memory-door.test.ts, so both read the same rule:
 *
 *  1. `.beyondles-shared.json` declares the module `brain-client` with dest
 *     `src/lib/brain-client`, and the copy is there. A Lab without the client
 *     fails: the client is mandatory, also for a Lab that only reads.
 *  2. `src/lib/platform/memory.ts` (the Lab's wrapper) is there and builds
 *     the client from the shared module.
 *  3. Every entry of `FUNCTIONS` in `src/server/functions.manifest.ts`
 *     declares `memory`: `{ writes: [...kinds], reads: boolean }` or
 *     `{ excluded: "<reason>" }`. Kinds are fact, decision, event, task, text.
 *  4. When any function writes, every delete path calls forget: the tenant
 *     deletion, the person deletion, and every service file of a writing
 *     function that deletes rows. The person deletion alone may instead
 *     export `PERSON_DELETION_FORGETS_NOTHING` with a written reason (at
 *     least 60 characters) when no Brain entry holds a person. A thing with an
 *     access list leaves through the shared package (trash, lock, purge) and
 *     changes its circle there, so its registry carries hooks that forget. A
 *     Lab without things (`types: {}`) has none to hook: it exports the reason
 *     as `NO_TABLES` (at least 60 characters) next to the empty registry. The
 *     delete paths forget there too.
 *  5. In a Lab with followers (`brainHooks(` in src/lib/access/hooks.ts) nothing
 *     but the runner writes into The Brain (`remember`, the outbox, `share`, also
 *     taken off the client first): it looks at the list first. A file
 *     with a delivery of its own exports `WRITES_TO_THE_BRAIN_ITSELF` with a
 *     written reason (at least 60 characters).
 *  6. Every forget names its reason (contract 1.5): `forgetMemory`,
 *     `forgetMemoryMany`, `forgetDeletedObjects` and the client's `forget`. The
 *     words are those of the copy of the Brain client, read from it. This is the
 *     early sign only: a reason held in a variable is not visible here, the
 *     type check sees it and the client refuses a missing one at run time.
 *
 * `FUNCTIONS` may be built from spreads (`...CORE_FUNCTIONS`) of constant
 * objects in other files; each is read, and one that cannot be read fails.
 *
 * Text only, no TypeScript import: the frame check runs with plain Node.
 * The manifest scanner skips strings and comments, so a route path such as
 * `/api/v1/notes/{noteId}` is no brace.
 */

import { resolveImport } from "./design-rules.mjs";

export const MEMORY_KINDS = ["fact", "decision", "event", "task", "text", "question"];
/** Kinds the client knows but no company takes yet: the old store of The Brain answers them with a 400. */
const NOT_TAKEN_YET = {
  question:
    "a company on the old store refuses it, and no Lab sends it until The Brain names the commit that takes it (write an open question as a fact)",
};

const MANIFEST = "src/server/functions.manifest.ts";
const WRAPPER = "src/lib/platform/memory.ts";
const CLIENT_DEST = "src/lib/brain-client";
const PERSON_DELETE_PATH = "src/server/services/platform-delete-member.ts";
const REGISTRY = "src/lib/access/registry.ts";
const HOOKS = "src/lib/access/hooks.ts";
const DELETE_PATHS = ["src/server/services/platform-delete.ts", PERSON_DELETE_PATH];

/**
 * The one allowance of rule 4, for the person deletion only: when nothing the
 * Lab writes to The Brain is about a person, the file says so in an exported
 * `PERSON_DELETION_FORGETS_NOTHING = "<reason>"` of at least 60 characters.
 * The tenant deletion never has an allowance.
 */
export function personDeletionForgetsNothing(source) {
  const m = /^\s*export\s+const\s+PERSON_DELETION_FORGETS_NOTHING\b[^=]*=\s*(["'`])([\s\S]*?)\1/m.exec(code(source));
  return Boolean(m && m[2].trim().length >= 60);
}
/** The wrapper's forget functions (src/lib/platform/memory.ts). */
const FORGET_CALL = /\b(forgetMemory|forgetMemoryMany|forgetDeletedObjects)\s*\(/;
/** In the hooks of the registry only: the marks of src/lib/access/brain-marks.ts, which forget first. */
const FOLLOWER_HOOKS = /\bbrainHooks\s*\(/;
/** In a service: the mark for the runner, set in the transaction that deletes. */
const MARK_CALL = /\bmarkForBrain\s*\(/;
/** The one frame file that writes. */
const RUNNER = "src/lib/access/brain-follow.ts";
/** On a client, or into the outbox of the shared client. A function of the Lab's own that is called `remember` is neither. */
const DIRECT_WRITE = /\.\s*remember\s*\(|(?:^|[^\w$])enqueueRemember\s*\(/;

/**
 * A file that has The Brain in its hands: there `share` (which gives an entry to another brain) and a
 * function taken off the client write as well. Elsewhere both are ordinary words.
 */
const HAS_THE_BRAIN = /\bfrom\s*["'][^"']*\/(?:brain-client|platform\/memory)["']|\bimport\s*\(\s*["'][^"']*\/(?:brain-client|platform\/memory)["']/;
const TAKEN_OR_SHARED = [
  /(?<!\bnavigator\s*\??)\.\s*share\b/,
  /\.\s*remember\b/,
  /\[\s*["'`](?:remember|share)["'`]\s*\]/,
  /\{[^{}]*\b(?:remember|share)\b[^{}]*\}\s*=(?![=>])/,
];
const writesDirectly = (text) => DIRECT_WRITE.test(text) || (HAS_THE_BRAIN.test(text) && TAKEN_OR_SHARED.some((way) => way.test(text)));

/** The one allowance of rule 5: `export const WRITES_TO_THE_BRAIN_ITSELF = "<reason>"`. */
function writesItself(source) {
  const m = /^\s*export\s+const\s+WRITES_TO_THE_BRAIN_ITSELF\b[^=]*=\s*(["'`])([\s\S]*?)\1/m.exec(code(source));
  return Boolean(m && m[2].trim().length >= 60);
}

/**
 * A statement that removes rows: any `.deleteMany(`, a `.delete(` with an
 * object argument (`{ where }`), a `.delete(` on a model of the database
 * client (`db.`, `tx.`, `trx.`, `prisma.`, `transaction.`), or SQL `DELETE FROM`.
 * A `.delete(key)` on a file store, a Map or a Set removes no row.
 */
const DELETE_STATEMENT =
  /\.\s*deleteMany\s*\(|\.\s*delete\s*\(\s*\{|\b(?:db|tx|trx|prisma|transaction)\s*\.\s*\w+\s*\.\s*delete\s*\(|\bDELETE\s+FROM\b/i;

/** True when the (comment-free) source removes rows of the database. */
export function deletesRows(source) {
  return DELETE_STATEMENT.test(source);
}

/** Index after the string literal that starts at `i` (quote at `i`). */
function skipString(src, i) {
  const quote = src[i];
  let j = i + 1;
  while (j < src.length) {
    if (src[j] === "\\") j += 2;
    else if (src[j] === quote) return j + 1;
    else j += 1;
  }
  return src.length;
}

/** Index after the comment that starts at `i`, or `i` when there is none. */
function skipComment(src, i) {
  if (src[i] !== "/") return i;
  if (src[i + 1] === "/") {
    const end = src.indexOf("\n", i);
    return end === -1 ? src.length : end;
  }
  if (src[i + 1] === "*") {
    const end = src.indexOf("*/", i + 2);
    return end === -1 ? src.length : end + 2;
  }
  return i;
}

/** The balanced `{...}` that starts at `open`, or null. */
function balancedObject(src, open) {
  if (src[open] !== "{") return null;
  let depth = 0;
  for (let i = open; i < src.length; ) {
    const after = skipComment(src, i);
    if (after !== i) {
      i = after;
      continue;
    }
    const c = src[i];
    if (c === '"' || c === "'" || c === "`") {
      i = skipString(src, i);
      continue;
    }
    if (c === "{") depth += 1;
    if (c === "}") {
      depth -= 1;
      if (depth === 0) return src.slice(open, i + 1);
    }
    i += 1;
  }
  return null;
}

/**
 * The entries of an object literal: `[{ name, props: Map<key, valueText> }]`,
 * one per `name: { ... }` member, with the entry's own keys and the raw text
 * of their values. `body` is the literal including its braces.
 */
export function objectEntries(body) {
  const entries = [];
  let depth = 0;
  let pendingName = null;
  let entry = null;
  let prop = null;
  let propStart = 0;
  const closeProp = (end) => {
    if (entry && prop) entry.props.set(prop, body.slice(propStart, end).trim());
    prop = null;
  };
  for (let i = 0; i < body.length; ) {
    const after = skipComment(body, i);
    if (after !== i) {
      i = after;
      continue;
    }
    const c = body[i];
    if (c === '"' || c === "'" || c === "`") {
      i = skipString(body, i);
      continue;
    }
    if (c === "{" || c === "[" || c === "(") {
      if (depth === 1 && c === "{" && pendingName) {
        entry = { name: pendingName, props: new Map() };
        entries.push(entry);
      }
      pendingName = null;
      depth += 1;
      i += 1;
      continue;
    }
    if (c === "}" || c === "]" || c === ")") {
      if (depth === 2 && c === "}") {
        closeProp(i);
        entry = null;
      }
      depth -= 1;
      i += 1;
      continue;
    }
    if (c === "," && depth === 2) {
      closeProp(i);
      i += 1;
      continue;
    }
    if (/[A-Za-z_$]/.test(c) && (depth === 1 || (depth === 2 && entry && !prop))) {
      const match = /^[A-Za-z_$][\w$]*/.exec(body.slice(i));
      const name = match[0];
      let j = i + name.length;
      while (/\s/.test(body[j] ?? "")) j += 1;
      if (body[j] === ":") {
        if (depth === 1) pendingName = name;
        else {
          prop = name;
          propStart = j + 1;
        }
        i = j + 1;
        continue;
      }
      i = j;
      continue;
    }
    i += 1;
  }
  return entries;
}

/**
 * The top level of an object literal: its keys (plain or quoted, any value)
 * and the names it spreads in (`...NAME`). `body` includes the braces.
 */
export function objectTopLevel(body) {
  const keys = [];
  const spreads = [];
  let depth = 0;
  for (let i = 0; i < body.length; ) {
    const after = skipComment(body, i);
    if (after !== i) {
      i = after;
      continue;
    }
    const c = body[i];
    if (c === '"' || c === "'" || c === "`") {
      const end = skipString(body, i);
      if (depth === 1 && c !== "`" && /^\s*:/.test(body.slice(end))) keys.push(body.slice(i + 1, end - 1));
      i = end;
      continue;
    }
    if (c === "{" || c === "[" || c === "(") depth += 1;
    else if (c === "}" || c === "]" || c === ")") depth -= 1;
    else if (depth === 1 && body.startsWith("...", i)) {
      const name = /^\.\.\.\s*([A-Za-z_$][\w$]*)/.exec(body.slice(i));
      spreads.push(name && !/^\s*[.([]/.test(body.slice(i + name[0].length)) ? name[1] : null);
      i += 3;
      continue;
    } else if (depth === 1 && /[A-Za-z_$]/.test(c) && !/[\w$.]/.test(body[i - 1] ?? "")) {
      const name = /^[A-Za-z_$][\w$]*/.exec(body.slice(i))[0];
      if (/^\s*:/.test(body.slice(i + name.length))) keys.push(name);
      i += name.length;
      continue;
    }
    i += 1;
  }
  return { keys, spreads };
}

/** `src` with every comment blanked to spaces (newlines kept), strings untouched. */
function blankComments(src) {
  let out = "";
  for (let i = 0; i < src.length; ) {
    const after = skipComment(src, i);
    if (after !== i) {
      out += src.slice(i, after).replace(/[^\n]/g, " ");
      i = after;
      continue;
    }
    const c = src[i];
    if (c === '"' || c === "'" || c === "`") {
      const end = skipString(src, i);
      out += src.slice(i, end);
      i = end;
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

/**
 * The object literal of `const NAME = { ... }` in `source` (exported or not,
 * with a type), or null. Only a real statement counts: comments are blanked
 * first, and the `const` starts a statement.
 */
export function constObject(source, name) {
  const text = blankComments(source);
  const at = new RegExp(`(?:^|[;{}])\\s*(?:export\\s+)?const\\s+${name}\\b[^;]*?=\\s*(?=\\{)`).exec(text);
  return at ? balancedObject(text, at.index + at[0].length) : null;
}

/** `src` with the text of every string blanked to spaces, the quotes kept. For code whose comments are blank. */
function blankStrings(src) {
  let out = "";
  for (let i = 0; i < src.length; ) {
    const c = src[i];
    if (c !== '"' && c !== "'" && c !== "`") {
      out += c;
      i += 1;
      continue;
    }
    const end = skipString(src, i);
    out += c + src.slice(i + 1, end - 1).replace(/[^\n]/g, " ") + src.slice(Math.max(end - 1, i + 1), end);
    i = end;
  }
  return out;
}

/** The members of an object literal, split at the commas of its top level. Comments and strings are blank already. */
function objectMembers(body) {
  const members = [];
  let depth = 0;
  let from = 1;
  for (let i = 1; i < body.length - 1; i += 1) {
    if ("{[(".includes(body[i])) depth += 1;
    else if ("}])".includes(body[i])) depth -= 1;
    else if (body[i] === "," && depth === 0) {
      members.push(body.slice(from, i).trim());
      from = i + 1;
    }
  }
  return [...members, body.slice(from, -1).trim()].filter(Boolean);
}

/** The one form this rule reads. Whatever is built in another way is judged like a registry with things. */
const EXPORTED_REGISTRY = /(?:^|[;}\n])\s*export\s+const\s+accessRegistry\b[^=;]*=\s*defineAccessRegistry\s*\(\s*(?=\{)/;
const END_OF_STATEMENT = /^\s*,?\s*\)\s*(?:;|$|(?=(?:export|import|const|let|type|interface|function|async|class|enum|declare)\b))/;

/**
 * A Lab without things (contract 24z.14 a): the registry THIS FILE EXPORTS says
 * `types: {}`, and the file exports the written reason `NO_TABLES`. The export is
 * the direct call of `defineAccessRegistry` and the only one in the file, and
 * every member of the object has a plain name, so nothing can lay types over the
 * empty ones. `tests/unit/access-wiring.test.ts` asks the loaded registry too.
 */
function hasNoThings(source) {
  const text = blankComments(source);
  const words = blankStrings(text);
  const reason = /^[ \t]*export\s+const\s+NO_TABLES\b[^=]*=\s*(["'`])([\s\S]*?)\1/m.exec(text);
  if (!reason || reason[2].trim().length < 60) return false;
  // Not a line inside a string.
  if (!/^[ \t]*export\b/.test(words.slice(reason.index))) return false;
  const used = words.replace(/\bimport\b[^;"'`]*\bfrom\b/g, "").match(/\bdefineAccessRegistry\b/g) ?? [];
  const at = EXPORTED_REGISTRY.exec(words);
  const start = at ? at.index + at[0].length : 0;
  const registry = at && balancedObject(words, start);
  if (used.length !== 1 || !registry || !END_OF_STATEMENT.test(words.slice(start + registry.length))) return false;
  const members = objectMembers(registry).map((member) => /^([A-Za-z_$][\w$]*)\s*(?::([\s\S]*))?$/.exec(member));
  if (members.includes(null)) return false;
  const types = members.filter((member) => member[1] === "types");
  return types.length === 1 && /^\s*\{\s*\}\s*$/.test(types[0][2] ?? "");
}

/** `{ spec, imported }` of the value import that brings `name` into `source`, or null. */
function importOf(source, name) {
  for (const m of source.matchAll(/\bimport\s+(?!type\s)\{([^}]*)\}\s*from\s*["']([^"']+)["']/g))
    for (const part of m[1].split(",")) {
      const [imported, local = imported] = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/);
      if (local === name && !/^type\s/.test(part.trim())) return { spec: m[2], imported };
    }
  return null;
}

/**
 * Where a constant object comes from: `{ rel, body }` for a `const NAME =
 * { ... }` in `rel` itself or in the file its `@/` or relative import names
 * (followed through re-imports), or null.
 */
export function resolveConstObject(rel, name, io, depth = 0) {
  if (depth > 20 || !io.exists(rel)) return null;
  const source = io.read(rel);
  const local = constObject(source, name);
  if (local) return { rel, body: local };
  const imp = importOf(source, name);
  if (!imp) return null;
  const target = resolveImport(rel, imp.spec, io.exists);
  return target ? resolveConstObject(target, imp.imported, io, depth + 1) : null;
}

/**
 * An object literal with its spreads resolved: `{ parts: [{ rel, body }],
 * problems: string[] }`, one part per literal (the given one first), each
 * spread `...NAME` read from its constant (cycle-safe). A spread that is no
 * readable constant object is a problem, never zero entries.
 */
export function spreadParts(rel, body, io, seen = new Set()) {
  const parts = [{ rel, body }];
  const problems = [];
  for (const name of objectTopLevel(body).spreads) {
    const found = name ? resolveConstObject(rel, name, io) : null;
    if (!found) {
      problems.push(
        `${rel}: cannot read the spread ...${name ?? "(expression)"} (spread only a constant object literal, declared here or imported by an @/ or relative path)`,
      );
      continue;
    }
    const key = `${found.rel}#${found.body.length}#${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const sub = spreadParts(found.rel, found.body, io, seen);
    parts.push(...sub.parts);
    problems.push(...sub.problems);
  }
  return { parts, problems };
}

/**
 * The entries of `FUNCTIONS` in the manifest with its spreads resolved:
 * `{ entries: [{ name, props, rel }], problems, found }`.
 */
export function manifestEntries(io, manifestRel = MANIFEST) {
  const literal = functionsLiteral(io.read(manifestRel));
  if (!literal) return { entries: [], problems: [], found: false };
  const { parts, problems } = spreadParts(manifestRel, literal, io);
  const entries = parts.flatMap((part) => objectEntries(part.body).map((e) => ({ ...e, rel: part.rel })));
  return { entries, problems, found: true };
}

/** The text of `export const FUNCTIONS = { ... }`, or null. */
export function functionsLiteral(manifest) {
  const at = /export\s+const\s+FUNCTIONS\b[^=]*=\s*/.exec(manifest);
  if (!at) return null;
  return balancedObject(manifest, at.index + at[0].length);
}

/** A constant's object literal (`const NAME: Type = { ... }`), or null. */
function constantObject(manifest, name) {
  const at = new RegExp(`\\bconst\\s+${name}\\b[^=]*=\\s*`).exec(manifest);
  if (!at) return null;
  return balancedObject(manifest, at.index + at[0].length);
}

/** The strings inside `[...]`. */
function stringList(text) {
  return [...text.matchAll(/["'`]([^"'`]*)["'`]/g)].map((m) => m[1]);
}

/**
 * What one `memory` value declares: `{ kind: "excluded" | "door" | "invalid",
 * writes: string[], problem?: string }`.
 */
export function readMemoryDoor(value, manifest, resolve = (name) => constantObject(manifest, name)) {
  let text = value.trim();
  if (/^[A-Za-z_$][\w$]*$/.test(text)) {
    const resolved = resolve(text);
    if (!resolved) return { kind: "invalid", writes: [], problem: `names ${text}, which is no object constant in the manifest` };
    text = resolved;
  }
  if (!text.startsWith("{")) return { kind: "invalid", writes: [], problem: "is not an object" };
  const excluded = /\bexcluded\s*:\s*(["'`])([\s\S]*?)\1/.exec(text);
  if (excluded) {
    if (excluded[2].trim().length < 10) return { kind: "invalid", writes: [], problem: "excludes without a written reason" };
    return { kind: "excluded", writes: [] };
  }
  const writes = /\bwrites\s*:\s*\[([^\]]*)\]/.exec(text);
  const reads = /\breads\s*:\s*(true|false)\b/.exec(text);
  if (!writes || !reads) return { kind: "invalid", writes: [], problem: "needs writes: [...] and reads: true|false, or excluded: \"<reason>\"" };
  const kinds = stringList(writes[1]);
  const unknown = kinds.filter((k) => !MEMORY_KINDS.includes(k));
  if (unknown.length > 0) return { kind: "invalid", writes: kinds, problem: `writes unknown kinds ${unknown.join(", ")} (allowed: ${MEMORY_KINDS.join(", ")})` };
  const refused = kinds.find((k) => Object.hasOwn(NOT_TAKEN_YET, k));
  if (refused) return { kind: "invalid", writes: kinds, problem: `writes ${refused}: ${NOT_TAKEN_YET[refused]}` };
  return { kind: "door", writes: kinds };
}

/** Code without line comments and block comments, so a comment may name a rule. */
function code(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

/**
 * The top-level items of the bracket that opens at `open`. `words` is the code
 * with comments and the inside of strings blank (it gives the structure),
 * `text` the same code with its strings (it gives the content); both have the
 * same length. Null when the bracket never closes.
 */
function itemsAt(words, text, open) {
  const items = [];
  let depth = 0;
  let from = open + 1;
  for (let i = open; i < words.length; i += 1) {
    const c = words[i];
    if (c === "(" || c === "[" || c === "{") depth += 1;
    else if (c === ")" || c === "]" || c === "}") {
      depth -= 1;
      if (depth === 0) {
        items.push(text.slice(from, i).trim());
        return { items: items.filter(Boolean), end: i + 1 };
      }
    } else if (c === "," && depth === 1) {
      items.push(text.slice(from, i).trim());
      from = i + 1;
    }
  }
  return null;
}

/** Where the words of the reasons stand, in the copy of the Brain client. */
const REASONS_FILE = `${CLIENT_DEST}/forget-reasons.ts`;

/** The words of the copy, or null when they cannot be read (rule 1 and the type check speak then). */
function forgetReasons(io) {
  if (!io.exists(REASONS_FILE)) return null;
  const list = /export\s+const\s+FORGET_REASONS\b[^=]*=\s*\[([^\]]*)\]/.exec(blankComments(io.read(REASONS_FILE)));
  return list ? stringList(list[1]) : null;
}

/**
 * What is wrong with the object literal that should name the reason, or null.
 * A value that is no literal is not judged: only the type check can read it.
 */
function reasonProblem(literal, words) {
  if (!literal.startsWith("{") || !literal.endsWith("}")) return /^(?:undefined|null)$/.test(literal) ? "" : null;
  const members = itemsAt(blankStrings(literal), literal, 0)?.items ?? [];
  const named = members.find((member) => /^(?:reason\b|["']reason["'])/.test(member));
  if (!named) return members.some((member) => member.startsWith("...")) ? null : "";
  const word = /^[^:]*:\s*(["'`])([^"'`$]*)\1$/.exec(named)?.[2];
  return word !== undefined && words && !words.includes(word) ? word : null;
}

/** `forgetMemory(…)` and its two neighbours take the reason as their third argument. */
const WRAPPER_FORGET = /(?<![\w$])(forgetMemory|forgetMemoryMany|forgetDeletedObjects)\s*(?:\?\.\s*)?\(/g;
/** `client.forget(who, what)`: the reason stands in the second argument. */
const CLIENT_FORGET = /\.\s*(forget)\s*(?:\?\.\s*)?\(/g;

/** Rule 6 for one file: one message per forget that names no reason, or a word the copy does not know. */
function reasonlessForgets(rel, source, words) {
  if (!source.includes("forget")) return [];
  const text = blankComments(source);
  const structure = blankStrings(text);
  const found = [];
  const look = (pattern, needed, at) => {
    for (const call of structure.matchAll(pattern)) {
      if (/\bfunction\s*\*?\s*$/.test(structure.slice(0, call.index))) continue;
      const list = itemsAt(structure, text, call.index + call[0].length - 1);
      // Followed by a block: a definition, not a call.
      if (!list || /^\s*\{/.test(structure.slice(list.end))) continue;
      if (list.items.some((item) => item.startsWith("..."))) continue;
      // Fewer than two arguments is another `forget`, not the client's.
      if (needed === 2 && list.items.length < 2) continue;
      const problem = list.items.length < needed ? "" : reasonProblem(list.items[at], words);
      if (problem === null) continue;
      const line = text.slice(0, call.index).split("\n").length;
      const known = words ? ` (one of ${words.join(", ")})` : "";
      found.push(
        problem === ""
          ? `${rel}:${line} calls ${call[1]} without a reason: every deletion in The Brain names why${known}`
          : `${rel}:${line} calls ${call[1]} with the reason "${problem}", which the Brain client does not know${known}`,
      );
    }
  };
  look(WRAPPER_FORGET, 3, 2);
  if (HAS_THE_BRAIN.test(text)) look(CLIENT_FORGET, 2, 1);
  return found;
}

/**
 * One line for every follower that says `neverWrote` (contract 24z.24 c). It is
 * no finding: the word is allowed, and this is how a review sees who claims it.
 */
export function neverWroteNotes(io) {
  if (!io.exists(HOOKS)) return [];
  const source = io.read(HOOKS);
  const followers = constObject(source, "brainFollowers");
  const named = (followers ? objectEntries(followers) : [])
    .filter((entry) => entry.props.has("neverWrote"))
    .map(({ name, props }) => {
      const reason = props.get("neverWrote").replace(/\s+/g, " ").replace(/^["'`]|["'`],?$/g, "");
      return `note: ${HOOKS}: the type "${name}" says it never wrote into The Brain (neverWrote: ${reason}). A deletion without The Brain counts it as forgotten: check it in the review.`;
    });
  // A claim that stands elsewhere (a follower in a constant) is still said, without its type.
  const said = (blankStrings(blankComments(source)).match(/\bneverWrote\s*:/g) ?? []).length;
  if (said > named.length)
    named.push(
      `note: ${HOOKS}: ${said - named.length} more use(s) of neverWrote, for a type this check cannot name. Check them in the review.`,
    );
  return named;
}

/**
 * The findings of the memory door rule. `io` = `{ read(rel), exists(rel) }`
 * with paths relative to the repo root, and `files()`, the code files of the
 * Lab's `src` for rules 5 and 6.
 */
export function memoryDoorFindings(io) {
  const findings = [];
  const fail = (message) => findings.push(message);

  // 1. The shared client.
  let shared = {};
  try {
    shared = io.exists(".beyondles-shared.json") ? JSON.parse(io.read(".beyondles-shared.json")) : {};
  } catch {
    fail(".beyondles-shared.json is not valid JSON");
  }
  if (!(shared.modules ?? []).some((m) => m.name === "brain-client" && m.dest === CLIENT_DEST))
    fail(`.beyondles-shared.json has no module { "name": "brain-client", "dest": "${CLIENT_DEST}" } (the Brain client is mandatory)`);
  for (const rel of [`${CLIENT_DEST}/index.ts`, `${CLIENT_DEST}/client.ts`, `${CLIENT_DEST}/.shared-version`]) {
    if (!io.exists(rel)) fail(`missing ${rel}: sync the brain-client module from beyondles-shared`);
  }

  // 2. The wrapper.
  if (!io.exists(WRAPPER)) fail(`missing ${WRAPPER} (the Lab's memory door on the shared client)`);
  else if (!/\bcreateBrainClient\s*\(/.test(code(io.read(WRAPPER))) || !/["']@\/lib\/brain-client["']/.test(io.read(WRAPPER)))
    fail(`${WRAPPER} does not build its client with createBrainClient from @/lib/brain-client`);

  // 3. Every function declares its memory door.
  if (!io.exists(MANIFEST)) {
    fail(`missing ${MANIFEST}`);
    return findings;
  }
  const manifest = io.read(MANIFEST);
  const { entries, problems, found } = manifestEntries(io);
  if (!found) {
    fail(`${MANIFEST} has no "export const FUNCTIONS = { ... }"`);
    return findings;
  }
  problems.forEach(fail);
  if (entries.length === 0 && problems.length === 0) fail(`${MANIFEST}: FUNCTIONS lists no function`);
  const writingServices = new Set();
  for (const entry of entries) {
    const value = entry.props.get("memory");
    if (value === undefined) {
      fail(`${MANIFEST}: ${entry.name} declares no memory door (memory: { writes, reads } or { excluded: "<reason>" })`);
      continue;
    }
    const door = readMemoryDoor(value, manifest, (name) => resolveConstObject(entry.rel, name, io)?.body ?? null);
    if (door.kind === "invalid") fail(`${MANIFEST}: ${entry.name}.memory ${door.problem}`);
    if (door.writes.length > 0) {
      const service = /^["'`]([^"'`]+)["'`]$/.exec(entry.props.get("service") ?? "")?.[1];
      if (service) writingServices.add(`src/server/services/${service}.ts`);
    }
  }

  // 4. Writes need forgets on every delete path.
  if (writingServices.size > 0) {
    for (const rel of DELETE_PATHS) {
      if (rel === PERSON_DELETE_PATH && io.exists(rel) && personDeletionForgetsNothing(io.read(rel))) continue;
      if (io.exists(rel) &&!FORGET_CALL.test(code(io.read(rel))))
        fail(`${rel} deletes without forgetting in The Brain (call forgetMemory/forgetMemoryMany from ${WRAPPER})`);
    }
    for (const rel of writingServices) {
      if (!io.exists(rel)) continue;
      const text = code(io.read(rel));
      if (DELETE_STATEMENT.test(text) && !FORGET_CALL.test(text) && !MARK_CALL.test(text))
        fail(`${rel} writes to The Brain and deletes rows, but never forgets (call forgetDeletedObjects after the delete)`);
    }
    if (io.exists(REGISTRY) && !hasNoThings(io.read(REGISTRY))) {
      const registry = code(io.read(REGISTRY));
      const hooks = io.exists(HOOKS) ? code(io.read(HOOKS)) : "";
      if (!/\bhooks\b\s*[:,}]/.test(registry) || !(FORGET_CALL.test(`${registry}\n${hooks}`) || FOLLOWER_HOOKS.test(hooks)))
        fail(`${REGISTRY}: the Lab writes to The Brain, but no type has hooks that forget when a thing is trashed, purged or shared with fewer people (see ${HOOKS})`);
    }
  }

  // 5. One way into The Brain, and it looks at the list first.
  if (io.exists(HOOKS) && FOLLOWER_HOOKS.test(code(io.read(HOOKS)))) {
    for (const rel of io.files?.() ?? []) {
      if (rel === RUNNER || rel.startsWith(`${CLIENT_DEST}/`)) continue;
      const source = io.read(rel);
      if (writesDirectly(code(source)) && !writesItself(source))
        fail(
          `${rel} writes to The Brain past the list (call markForBrain in the transaction of the change and say what is worth knowing in entriesOf, ${HOOKS}; a file with a delivery of its own exports WRITES_TO_THE_BRAIN_ITSELF with the reason)`,
        );
    }
  }

  // 6. Every forget names its reason.
  const words = forgetReasons(io);
  for (const rel of io.files?.() ?? []) {
    if (rel.startsWith(`${CLIENT_DEST}/`)) continue;
    reasonlessForgets(rel, io.read(rel), words).forEach(fail);
  }
  return findings;
}
