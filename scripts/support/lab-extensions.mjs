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

/** Block 35: every Lab extension rule. */
export function labExtensionFindings({ files }) {
  return [...credentialReaderFindings(files)];
}
