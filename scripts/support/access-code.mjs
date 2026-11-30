/**
 * Block 31 of the frame check: no local access code.
 *
 * Who may see, edit or manage an object is decided by the shared rules
 * (platform-client, generated from beyondles-shared) through the frame's thin
 * wrappers. A Lab that defines its own `canEdit` or `visibleWhere` answers the
 * same question differently from every other product, and nobody notices
 * until a person sees what they should not. Imports and calls pass; a
 * DEFINITION of one of these names outside the wrappers fails.
 */
import { codeFilesIn, codeLines } from "./driver.mjs";

/** The names the frame's wrappers and the shared client export (verified 2026-11-30). */
export const ACCESS_NAMES = [
  "canSee",
  "canEdit",
  "canManage",
  "visibleWhere",
  "chooseContainer",
  "allowedVisibilities",
  "resolvePersonAccess",
];

/** The frame's wrappers around the shared rules. */
export const ACCESS_WRAPPERS = [
  "src/lib/access-rules.ts",
  "src/lib/rbac.ts",
  "src/lib/platform-access.ts",
  "src/lib/platform/access.ts",
];

const NAMES = ACCESS_NAMES.join("|");
const DEFINITION = new RegExp(
  `\\bfunction\\s*\\*?\\s*(${NAMES})\\s*[<(]|\\b(?:const|let|var)\\s+(${NAMES})\\s*[:=]`,
);

/**
 * `const canEdit = canAdmin("settings:write");` keeps the ANSWER of a shared
 * check in a variable: one call and nothing else on the right-hand side is
 * not own access logic. Everything else (a comparison, an arrow function, a
 * function) is.
 */
const SINGLE_CALL = /^\s*(await\s+)?[A-Za-z_$][\w$.]*\([^;]*\)\s*;?\s*$/;

export function accessCodeFindings(ctx) {
  const out = [];
  for (const rel of codeFilesIn(ctx, ["src"], /\.(ts|tsx|js|mjs)$/)) {
    if (ACCESS_WRAPPERS.includes(rel)) continue;
    const lines = codeLines(ctx.read(rel));
    for (const [i, { line, n }] of lines.entries()) {
      const m = DEFINITION.exec(line);
      if (!m) continue;
      if (m[2]) {
        let rhs = line.slice(line.indexOf("=", m.index) + 1);
        if (!rhs.trim())
          rhs = lines.slice(i + 1).find((l) => l.line.trim())?.line ?? "";
        if (line.indexOf("=", m.index) !== -1 && SINGLE_CALL.test(rhs))
          continue;
      }
      if (m)
        out.push(
          `${rel}:${n}: defines its own ${m[1] ?? m[2]}; access is decided by the shared rules only. Import it from @/lib/access-rules (or @/lib/rbac) and delete the local definition`,
        );
    }
  }
  return out;
}
