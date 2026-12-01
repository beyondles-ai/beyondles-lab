/**
 * Block 34 of check-frame (docs/FRAME.md 5.4, card #495 part 2, owner
 * decision of 2026-12-01): keys for a person's own programs are created in
 * the Beyondles Suite only (`bk_...`, exchanged at the platform). A Lab keeps
 * creating WORKER keys for its own jobs and integrations, and keeps verifying
 * every key it issued before, but no service, action, page or script of a
 * Lab creates a key of a personal kind. So a Lab must not:
 *
 *  - create a key row (`create`, `createMany`, `upsert` on a key model)
 *    without the literal kind "WORKER": the schema's default kind is the
 *    personal `USER`, and a kind taken from the caller may be personal,
 *  - name a personal kind (`USER`, `PERSON`) in such a call,
 *  - insert into the key table with raw SQL without the kind 'WORKER',
 *  - offer a personal kind on a screen (`name="kind"` with a
 *    `value="user"` / `value="person"` option).
 *
 * Key models are read from prisma/schema.prisma: a model whose name ends in
 * `Key` or `ApiKey`, or that is mapped to a table `api_keys` / `*_api_keys`.
 * Without a schema the template's `apiKey` is assumed.
 *
 * Text rules on purpose (no parser): comments are blanked first, so a
 * comment may NAME a rule. A finding is a line of code.
 */

import { codeOnly } from "./driver.mjs";

const PERSONAL_KIND = /["'`](?:USER|PERSON)["'`]/;
const WORKER_KIND = /\bkind\s*:\s*["'`]WORKER["'`]/;
const CREATE_CALL = (accessor) =>
  new RegExp(`\\.${accessor}\\s*\\.\\s*(create|createMany|upsert)\\s*\\(`, "g");
const RAW_INSERT = /\binsert\s+into\s+["`]?(?:\w+\.)?["`]?\w*api_?keys?\b/i;
const KIND_FIELD = /\bname\s*=\s*\{?\s*["'`]kind["'`]/;
const PERSONAL_OPTION = /\bvalue\s*=\s*\{?\s*["'`](?:user|person)["'`]/i;

const WHY =
  "keys for a person's programs are created in the Beyondles Suite (docs/FRAME.md 5.4); a Lab creates WORKER keys only";

/** The Prisma client accessors (`apiKey`) of every key model in the schema. */
export function apiKeyAccessors(schema) {
  const out = [];
  const models = String(schema ?? "").matchAll(
    /^\s*model\s+(\w+)\s*\{([\s\S]*?)^\s*\}/gm,
  );
  for (const [, name, body] of models) {
    const map = /@@map\(\s*"([^"]+)"/.exec(body)?.[1] ?? "";
    if (/Key$/.test(name) || /(^|_)api_keys?$/.test(map))
      out.push(name.charAt(0).toLowerCase() + name.slice(1));
  }
  return out.length > 0 ? [...new Set(out)] : ["apiKey"];
}

/** The text from the `(` at `open` to its matching `)` (or the end). */
function callText(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === "(") depth += 1;
    else if (text[i] === ")") {
      depth -= 1;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  return text.slice(open);
}

const lineOf = (text, index) => text.slice(0, index).split("\n").length;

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
      for (const match of code.matchAll(CREATE_CALL(accessor))) {
        const open = match.index + match[0].length - 1;
        const call = callText(code, open);
        const at = `${rel}:${lineOf(code, match.index)}`;
        if (PERSONAL_KIND.test(call))
          findings.push(
            `${at}: creates a key of a personal kind (USER or PERSON): ${WHY}`,
          );
        else if (!WORKER_KIND.test(call))
          findings.push(
            `${at}: creates a key but does not set kind "WORKER" (the default and a kind taken from the caller can be personal): ${WHY}`,
          );
      }
    }

    const lines = code.split("\n");
    lines.forEach((line, i) => {
      if (RAW_INSERT.test(line) && !/["'`]WORKER["'`]/.test(line))
        findings.push(
          `${rel}:${i + 1}: inserts a key with raw SQL without the kind 'WORKER': ${WHY}`,
        );
    });

    if (KIND_FIELD.test(code)) {
      lines.forEach((line, i) => {
        if (PERSONAL_OPTION.test(line))
          findings.push(
            `${rel}:${i + 1}: offers a personal key kind on a screen: ${WHY}; link to the Suite's /settings/access instead`,
          );
      });
    }
  }
  return findings;
}
