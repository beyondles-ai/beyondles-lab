/**
 * Block 35 of check-frame (docs/FRAME.md 7c): the Lab extension points.
 * Every Lab need has ONE named place in the frame; these rules keep each
 * place narrow, so no Lab grows its own special path around it.
 *
 *  35a  Only src/lib/credential.ts reads the `Authorization` header to find a
 *       key. No other file in src/ calls `.get("authorization")` (any case),
 *       so a Lab key sent as Bearer is recognised in exactly one place and no
 *       token reaches two verifiers.
 *
 *  35d  src/lib/health-extra.ts (Lab-owned, public answer) stays cheap and
 *       says only state words: it exports labHealthFields, has no async code,
 *       no fetch, no import of the database, Prisma, a door or a generated
 *       client, and uses a setting only as a test (`Boolean(process.env.X)`,
 *       `process.env.X ? "ok" : ...`, `=== / !==`), never its value.
 *
 * Text rules on purpose (no parser): comments are blanked first, so a
 * comment may NAME a rule. A finding names the file and the rule.
 */

import { codeOnly } from "./driver.mjs";

/** Files allowed to read the Authorization header. Generated doors are read-only copies. */
const AUTHORIZATION_READERS = new Set(["src/lib/credential.ts"]);
const GENERATED = /^src\/lib\/(?:doors|tool-door|platform-client|brain-client|notifications)\//;
const READS_AUTHORIZATION = /\.get\(\s*["'`]authorization["'`]\s*\)/i;

/** 35a: nobody but src/lib/credential.ts reads Authorization. */
export function credentialReaderFindings(files) {
  const out = [];
  for (const { rel, text } of files) {
    if (!rel.startsWith("src/") || AUTHORIZATION_READERS.has(rel) || GENERATED.test(rel)) continue;
    if (READS_AUTHORIZATION.test(codeOnly(text)))
      out.push(
        `${rel}: reads the Authorization header itself; read credentials only through readCredential() from src/lib/credential.ts (docs/FRAME.md 7c, check 35a)`,
      );
  }
  return out;
}

const HEALTH_EXTRA = "src/lib/health-extra.ts";
const HEALTH_FORBIDDEN_IMPORT =
  /\bfrom\s+["'`](?:@\/lib\/db|@prisma\/|@\/lib\/(?:platform|doors|tool-door|platform-client|brain-client|notifications)\b)[^"'`]*["'`]/;
const ENV_USE = /process\.env(?:\.\w+|\[[^\]]+\])/g;

/** 35d: the Lab's health fields stay cheap and never leak a setting. */
export function healthExtraFindings(files) {
  const file = files.find((f) => f.rel === HEALTH_EXTRA);
  if (!file) return [];
  const code = codeOnly(file.text);
  const out = [];
  const why = "(docs/FRAME.md 7c, check 35d)";
  if (!/export\s+function\s+labHealthFields\s*\(/.test(code))
    out.push(`${HEALTH_EXTRA}: does not export a synchronous function labHealthFields() ${why}`);
  if (/\basync\b|\bawait\b/.test(code)) out.push(`${HEALTH_EXTRA}: uses async code; health fields are synchronous ${why}`);
  if (/\bfetch\s*\(/.test(code)) out.push(`${HEALTH_EXTRA}: calls fetch; health fields make no network call ${why}`);
  if (HEALTH_FORBIDDEN_IMPORT.test(code))
    out.push(`${HEALTH_EXTRA}: imports the database, Prisma, a door or a generated client ${why}`);
  for (const match of code.matchAll(ENV_USE)) {
    const before = code.slice(Math.max(0, match.index - 8), match.index);
    const after = code.slice(match.index + match[0].length, match.index + match[0].length + 6);
    if (/Boolean\(\s*$/.test(before) || /^\s*(?:\?(?![?.])|===|!==)/.test(after)) continue;
    out.push(`${HEALTH_EXTRA}: returns or passes on the value of ${match[0]}; report a state word, never a setting's value ${why}`);
  }
  return out;
}

/** Block 35: every Lab extension rule. */
export function labExtensionFindings({ files }) {
  return [...credentialReaderFindings(files), ...healthExtraFindings(files)];
}
