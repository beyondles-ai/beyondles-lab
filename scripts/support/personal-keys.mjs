/**
 * Block 34 of check-frame (docs/FRAME.md 5.4, card #495 part 2, owner
 * decision of 2026-12-01): keys for a person's own programs are created in
 * the Beyondles Suite only (`bk_...`, exchanged at the platform). A Lab keeps
 * creating WORKER keys for its own jobs and integrations, and keeps verifying
 * every key it issued before, but no service, action, page or script of a
 * Lab creates a key of a personal kind. So a Lab must not:
 *
 *  - create a key row (`create`, `createMany`, `upsert` on a key model)
 *    without the key's own literal kind "WORKER" (`"WORKER"` or
 *    `ApiKeyKind.WORKER`): the schema's default kind is the personal `USER`,
 *    and a kind taken from the caller may be personal; a "WORKER" nested in
 *    another field does not count,
 *  - set any other kind in such a call, `update` and `updateMany` included
 *    (an update could turn a worker key into a personal one),
 *  - name a personal kind (`USER`, `PERSON`) in such a call,
 *  - insert into the key table with raw SQL without the kind 'WORKER'
 *    (read over the whole statement),
 *  - offer a personal kind on a screen (`name="kind"` with a
 *    `value="user"` / `value="person"` option).
 *
 * Key models are read from prisma/schema.prisma: a model mapped to a table
 * `api_keys` / `*_api_keys`, the model `ApiKey`, or a model named `...Key`
 * with a `kind` field of an enum that has the value `WORKER`. Without a key
 * model in the schema the template's `apiKey` is assumed.
 *
 * Text rules on purpose (no parser): comments are blanked first, so a
 * comment may NAME a rule. A finding is a line of code.
 */

import { codeOnly } from "./driver.mjs";

const PERSONAL_KIND = /["'`](?:USER|PERSON)["'`]/;
const WORKER_KIND = /\bkind\s*:\s*(?:["'`]WORKER["'`]|\w+\.WORKER\b)/;
const WORKER_VALUE = /^(?:["'`]WORKER["'`]|\w+\.WORKER)$/;
const KIND_VALUE = /\bkind\s*:\s*([^,}\n]+)/g;
const KIND_SHORTHAND = /[{,]\s*kind\s*(?=[,}])/;
const KEY_CALL = (accessor) =>
  new RegExp(
    `(?:\\.\\s*${accessor}|\\[\\s*["'\`]${accessor}["'\`]\\s*\\])\\s*\\.\\s*(createMany|create|upsert|updateMany|update)\\s*\\(`,
    "g",
  );
const RAW_INSERT =
  /\binsert\s+into\s+(?:["`]?\w+["`]?\s*\.\s*)?["`]?\w*api_?keys?\b/gi;
const KIND_FIELD = /\bname\s*=\s*\{?\s*["'`]kind["'`]/;
const PERSONAL_OPTION = /\bvalue\s*=\s*\{?\s*["'`](?:user|person)["'`]/i;

const WHY =
  "keys for a person's programs are created in the Beyondles Suite (docs/FRAME.md 5.4); a Lab creates WORKER keys only";

/** The Prisma client accessors (`apiKey`) of every key model in the schema. */
export function apiKeyAccessors(schema) {
  const text = String(schema ?? "");
  const workerEnums = new Set();
  for (const [, name, body] of text.matchAll(
    /^\s*enum\s+(\w+)\s*\{([\s\S]*?)^\s*\}/gm,
  ))
    if (/^\s*WORKER\b/m.test(body)) workerEnums.add(name);

  const out = [];
  for (const [, name, body] of text.matchAll(
    /^\s*model\s+(\w+)\s*\{([\s\S]*?)^\s*\}/gm,
  )) {
    const map = /@@map\(\s*"([^"]+)"/.exec(body)?.[1] ?? "";
    const kindType = /^\s*kind\s+(\w+)/m.exec(body)?.[1] ?? "";
    if (
      /(^|_)api_keys?$/.test(map) ||
      name === "ApiKey" ||
      (/Key$/.test(name) && workerEnums.has(kindType))
    )
      out.push(name.charAt(0).toLowerCase() + name.slice(1));
  }
  return out.length > 0 ? [...new Set(out)] : ["apiKey"];
}

const OPEN = "({[";
const CLOSE = ")}]";

/** The index just after the string literal that starts at `i`. */
function skipString(text, i) {
  const quote = text[i];
  for (let j = i + 1; j < text.length; j += 1) {
    if (text[j] === "\\") j += 1;
    else if (text[j] === quote) return j + 1;
  }
  return text.length;
}

/** The text from the bracket at `open` to its matching bracket (or the end). */
function balanced(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const c = text[i];
    if (c === '"' || c === "'" || c === "`") {
      i = skipString(text, i) - 1;
    } else if (OPEN.includes(c)) depth += 1;
    else if (CLOSE.includes(c)) {
      depth -= 1;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  return text.slice(open);
}

/**
 * The value texts at depth 1 of the object or array literal `literal`
 * (starting with `{` or `[`): for an object the value of property `name`
 * (or null), for an array its elements.
 */
function topLevel(literal, name) {
  const parts = [];
  let depth = 0;
  let start = 1;
  for (let i = 0; i < literal.length; i += 1) {
    const c = literal[i];
    if (c === '"' || c === "'" || c === "`") {
      i = skipString(literal, i) - 1;
    } else if (OPEN.includes(c)) depth += 1;
    else if (CLOSE.includes(c)) {
      depth -= 1;
      if (depth === 0) parts.push(literal.slice(start, i));
    } else if (c === "," && depth === 1) {
      parts.push(literal.slice(start, i));
      start = i + 1;
    }
  }
  if (literal[0] === "[") return parts.map((p) => p.trim()).filter(Boolean);
  for (const part of parts) {
    const m = new RegExp(`^\\s*["']?${name}["']?\\s*:\\s*([\\s\\S]*)$`).exec(
      part,
    );
    if (m) return m[1].trim();
  }
  return null;
}

/** Whether a value text is an object literal whose own kind is a WORKER value. */
const ownKindIsWorker = (value) =>
  value.startsWith("{") &&
  WORKER_VALUE.test(
    (topLevel(value, "kind") ?? "").replace(/\s+as\s+[\w.]+$/, "").trim(),
  );

/** The literal argument object of a call text `(...)`, or null. */
function argsOf(call) {
  const inner = call.slice(1).trimStart();
  return inner.startsWith("{") ? balanced(inner, 0) : null;
}

/**
 * The texts a call writes: `data`, or `create` and `update` of an upsert.
 * The whole call when its argument is not a literal object. A `where` or
 * `select` naming a kind (revoking older personal keys) writes no kind.
 */
function writtenText(method, call) {
  const args = argsOf(call);
  if (args === null) return call;
  const names = method === "upsert" ? ["create", "update"] : ["data"];
  return names
    .map((name) => topLevel(args, name))
    .filter((value) => value !== null)
    .join("\n");
}

/**
 * Whether the row a create-like call writes carries its own kind WORKER.
 * `true`/`false` when the row is a literal, `null` when it is not (a
 * variable or a call): then a WORKER kind anywhere in the call is accepted.
 */
function rowsAreWorker(method, call) {
  const args = argsOf(call);
  if (args === null) return null;
  const rows = topLevel(args, method === "upsert" ? "create" : "data");
  if (rows === null) return null;
  if (rows.startsWith("{")) return ownKindIsWorker(rows);
  if (rows.startsWith("[")) {
    const items = topLevel(balanced(rows, 0));
    if (items.some((item) => !item.startsWith("{"))) return null;
    return items.every(ownKindIsWorker);
  }
  return null;
}

/** Every kind value the call sets that is not a WORKER value. */
function otherKinds(call) {
  const out = [];
  for (const [, raw] of call.matchAll(KIND_VALUE)) {
    const value = raw.replace(/\s+as\s+[\w.]+\s*$/, "").trim();
    if (!WORKER_VALUE.test(value)) out.push(value);
  }
  if (KIND_SHORTHAND.test(call)) out.push("kind");
  return out;
}

const lineOf = (text, index) => text.slice(0, index).split("\n").length;

/** The raw SQL statement from `index` to the end of its string or statement. */
function statementAt(code, index) {
  const rest = code.slice(index);
  const end = rest.search(/[`;]/);
  return end === -1 ? rest : rest.slice(0, end);
}

/**
 * @param {object} input
 * @param {{ rel: string, text: string }[]} input.files  code under src/ and scripts/ (generated copies and the check's own files removed)
 * @param {string} input.schema  prisma/schema.prisma ("" when missing)
 * @returns {string[]}
 */
export function personalKeyFindings({ files, schema }) {
  const findings = [];
  const accessors = apiKeyAccessors(schema);

  for (const { rel, text } of files) {
    const code = codeOnly(String(text));

    for (const accessor of accessors) {
      for (const match of code.matchAll(KEY_CALL(accessor))) {
        const method = match[1];
        const open = match.index + match[0].length - 1;
        const call = balanced(code, open);
        const at = `${rel}:${lineOf(code, match.index)}`;
        const creates = !method.startsWith("update");
        const missing = `${at}: ${creates ? "creates" : "changes"} a key but does not set kind "WORKER" (the default and a kind taken from the caller can be personal): ${WHY}`;

        const written = writtenText(method, call);

        if (PERSONAL_KIND.test(written)) {
          findings.push(
            `${at}: ${creates ? "creates" : "changes"} a key of a personal kind (USER or PERSON): ${WHY}`,
          );
        } else if (otherKinds(written).length > 0) {
          findings.push(missing);
        } else if (creates) {
          const worker = rowsAreWorker(method, call);
          if (worker === false || (worker === null && !WORKER_KIND.test(call)))
            findings.push(missing);
        }
      }
    }

    for (const match of code.matchAll(RAW_INSERT)) {
      const statement = statementAt(code, match.index);
      if (
        PERSONAL_KIND.test(statement) ||
        !/["'`]WORKER["'`]/.test(statement)
      )
        findings.push(
          `${rel}:${lineOf(code, match.index)}: inserts a key with raw SQL without the kind 'WORKER': ${WHY}`,
        );
    }

    if (KIND_FIELD.test(code)) {
      code.split("\n").forEach((line, i) => {
        if (PERSONAL_OPTION.test(line))
          findings.push(
            `${rel}:${i + 1}: offers a personal key kind on a screen: ${WHY}; link to the Suite's /settings/access instead`,
          );
      });
    }
  }
  return findings;
}
