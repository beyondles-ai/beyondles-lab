/**
 * Block 31 of the frame check: no local access code.
 *
 * Who may see, edit or manage an object is decided by the shared rules
 * (platform-client, generated from beyondles-shared) through the frame's thin
 * wrappers. A Lab that defines its own `canEdit` or `visibleWhere` answers the
 * same question differently from every other product, and nobody notices
 * until a person sees what they should not.
 *
 * What fails:
 *  - a DEFINITION of one of these names outside the wrappers: `function
 *    canEdit`, `const canEdit = (...) =>`, `const canEdit = function`;
 *  - a variable of one of these names whose value compares the owner, a role
 *    or the organisation (`const canManage = row.ownerUserId === me`): that is
 *    an access decision written by hand, whatever it is called;
 *  - inside src/lib/access-rules.ts (the Lab types it on its own model, so
 *    block 18 cannot pin it): canSee, canEdit and canManage are one call of
 *    the shared rule, and visibleWhere scopes the organisation and calls the
 *    shared visibilityWhere. src/lib/platform/access.ts defines none of them.
 *
 * What passes: imports and calls, and a variable that holds a status or the
 * answer of a shared check (`const canEdit = post.status === "DRAFT"`,
 * `const canEdit = canAdmin("settings:write")`, `const canEdit = true`).
 */
import { codeFilesIn, codeLines, codeOnly, importsOf } from "./driver.mjs";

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

/** The frame's wrappers around the shared rules (rbac.ts and platform-access.ts are pinned by block 18). */
export const ACCESS_WRAPPERS = [
  "src/lib/access-rules.ts",
  "src/lib/rbac.ts",
  "src/lib/platform-access.ts",
  "src/lib/platform/access.ts",
];

const NAMES = ACCESS_NAMES.join("|");
/** `function canEdit(`, `function* canEdit<`. */
const FUNCTION_DEF = new RegExp(`\\bfunction\\s*\\*?\\s*(${NAMES})\\s*[<(]`);
/** `const canEdit =` (the value decides whether it is a definition). */
const VARIABLE = new RegExp(`\\b(?:const|let|var)\\s+(${NAMES})\\b[^=]*=(?!=)`);
/** A value that is a function: an arrow, `function`, `async (`. */
const FUNCTION_VALUE =
  /^\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>|<[^>]*>\s*\()/;
/** A value that compares the owner, a role or the organisation. */
const ACCESS_COMPARISON =
  /\b(ownerUserId|ownerId|userId|role|roles|organisationId|organizationId|isAdmin|isOwner)\b[^;]*?(===|!==|==|!=|\.includes\()|(===|!==|==|!=)[^;]*?\b(ownerUserId|ownerId|userId|role|roles|organisationId|organizationId)\b/;

/** The body of the function whose definition starts at `index` in `code`, or null. */
function functionBody(code, index) {
  const paren = code.indexOf("(", index);
  if (paren === -1) return null;
  let depth = 0;
  let i = paren;
  for (; i < code.length; i += 1) {
    if (code[i] === "(") depth += 1;
    else if (code[i] === ")") {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  const open = code.indexOf("{", i);
  if (open === -1) return null;
  depth = 0;
  for (let j = open; j < code.length; j += 1) {
    if (code[j] === "{") depth += 1;
    else if (code[j] === "}") {
      depth -= 1;
      if (depth === 0) return code.slice(open + 1, j);
    }
  }
  return null;
}

/** What each wrapper in access-rules.ts must be. */
// Arguments are the wrapper's own parameters, passed on unchanged: plain
// names or property reads (`object.type`), never a new or spread object, so
// no wrapper forges a context (for example an organisationId copied from the row).
const ARG = String.raw`[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*`;
const ARGS = String.raw`\(\s*${ARG}(?:\s*,\s*${ARG})*\s*\)`;
const WRAPPER_BODY = {
  // The one addition: the Lab's see-only rules (src/lib/access-extra.ts),
  // through the frame's seeOnlyMatch with exactly the arguments of
  // sharedCanSee. canEdit and canManage take no addition.
  canSee: new RegExp(String.raw`^return\s+sharedCanSee(${ARGS})(?:\s*\|\|\s*seeOnlyMatch(${ARGS}))?;?$`),
  canEdit: new RegExp(String.raw`^return\s+sharedCanEdit${ARGS};?$`),
  canManage: new RegExp(String.raw`^return\s+sharedCanManage${ARGS};?$`),
};

const sameArgs = (a, b) => a.replace(/\s+/g, "") === b.replace(/\s+/g, "");

function wrapperOk(name, body) {
  const m = WRAPPER_BODY[name].exec(body);
  if (!m) return false;
  return name !== "canSee" || m[2] === undefined || sameArgs(m[1], m[2]);
}

/**
 * The frame's see-only helpers in access-rules.ts, unchanged apart from white
 * space: they bind a see-only rule to a person with product access and to the
 * row's organisation, and keep the shared visibility in the OR. A Lab never
 * edits them (a comma expression or a dropped guard would open every row of
 * the organisation).
 */
const FRAME_HELPERS = {
  seeOnlyFor: `{ const rule = SEE_ONLY_RULES[type]; if (!rule) return null; if (ctx.source === "agent") return null; if (typeof ctx.userId !== "string" || ctx.userId === "" || !hasProductAccess(ctx)) return null; return { rule, person: { userId: ctx.userId, organisationId: ctx.organisationId } }; }`,
  seeWhere: `{ const shared = visibilityWhere(ctx, type); const extra = seeOnlyFor(ctx, type); if (!extra) return shared; const branch = extra.rule.where(extra.person); const clauses = Array.isArray(shared.OR) ? (shared.OR as Record<string, unknown>[]) : []; return { OR: [...clauses, branch] }; }`,
  seeOnlyMatch: `{ const extra = seeOnlyFor(ctx, type); if (!extra) return false; const record = row as unknown as Record<string, unknown>; if (record.organisationId !== ctx.organisationId) return false; try { return extra.rule.matches(extra.person, record) === true; } catch { return false; } }`,
};
const norm = (t) => t.replace(/\s+/g, " ").replace(/\s*([{}();,[\]])\s*/g, "$1").trim();

function frameHelperFindings(rel, code) {
  const out = [];
  for (const [name, expected] of Object.entries(FRAME_HELPERS)) {
    const defs = [...code.matchAll(new RegExp(String.raw`\bfunction\s+${name}\s*\(`, "g"))];
    if (defs.length === 0) continue;
    const body = defs.length === 1 ? functionBody(code, defs[0].index) : null;
    const n = code.slice(0, defs[0].index).split("\n").length;
    if (defs.length > 1 || body == null || norm(`{${body}}`) !== norm(expected))
      out.push(`${rel}:${n}: ${name} is frame code; take the template's text unchanged (block 31)`);
  }
  return out;
}

function accessRulesFindings(ctx) {
  const rel = "src/lib/access-rules.ts";
  if (!ctx.exists(rel)) return [];
  const code = codeOnly(ctx.read(rel));
  const out = frameHelperFindings(rel, code);
  if (!/from\s*["']@\/lib\/platform-client\/core\/rules["']/.test(code))
    out.push(
      `${rel} does not import the shared rules from @/lib/platform-client/core/rules; take the template's file and keep only the typing on your model`,
    );
  for (const m of code.matchAll(
    /\bexport\s+function\s+(canSee|canEdit|canManage|visibleWhere)\b/g,
  )) {
    const body = functionBody(code, m.index)?.replace(/\s+/g, " ").trim();
    const n = code.slice(0, m.index).split("\n").length;
    if (body === null || body === undefined) continue;
    if (m[1] === "visibleWhere") {
      // The frame's seeWhere (shared visibilityWhere plus the see-only rules)
      // counts as the shared call when its own body calls visibilityWhere.
      const at = code.search(/\bfunction\s+seeWhere\s*\(/);
      const seeWhere = /\bseeWhere\(/.test(body) && at !== -1 ? functionBody(code, at) ?? "" : "";
      if (
        !/organisationId:\s*ctx\.organisationId/.test(body) ||
        !(/\bvisibilityWhere\(/.test(body) || /\bvisibilityWhere\(/.test(seeWhere))
      )
        out.push(
          `${rel}:${n}: visibleWhere must scope { organisationId: ctx.organisationId } and call the shared visibilityWhere; own access code is not allowed here either`,
        );
    } else if (!wrapperOk(m[1], body))
      out.push(
        `${rel}:${n}: ${m[1]} must be only \`return shared${m[1][0].toUpperCase()}${m[1].slice(1)}(...)\`; own access code is not allowed in the wrapper`,
      );
  }
  return out;
}

/**
 * src/lib/access-extra.ts (Lab-owned, docs/FRAME.md 7c): see-only branches
 * as data. It imports nothing but types of src/lib/platform/access (no
 * database, no door, no access-rules or rbac), and nothing outside
 * access-rules.ts reads SEE_ONLY_RULES, so no other code turns a see-only
 * rule into an edit right.
 */
const ACCESS_EXTRA = "src/lib/access-extra.ts";

function accessExtraFindings(ctx) {
  const out = [];
  if (ctx.exists(ACCESS_EXTRA)) {
    for (const { spec, typeOnly, line } of importsOf(ctx.read(ACCESS_EXTRA))) {
      if (spec === "@/lib/platform/access" && typeOnly) continue;
      out.push(
        `${ACCESS_EXTRA}:${line}: imports ${spec ?? "a computed module"}; see-only rules are plain data (only \`import type\` from @/lib/platform/access)`,
      );
    }
  }
  for (const rel of codeFilesIn(ctx, ["src"], /\.(ts|tsx|js|mjs)$/)) {
    if (rel === ACCESS_EXTRA || rel === "src/lib/access-rules.ts") continue;
    for (const { line, n } of codeLines(ctx.read(rel))) {
      if (/SEE_ONLY_RULES|["']@\/lib\/access-extra["']/.test(line))
        out.push(
          `${rel}:${n}: reads the see-only rules; only src/lib/access-rules.ts (canSee, visibleWhere) may, so a see-only rule never becomes an edit right`,
        );
    }
  }
  return out;
}

export function accessCodeFindings(ctx) {
  const out = [...accessRulesFindings(ctx), ...accessExtraFindings(ctx)];
  for (const rel of codeFilesIn(ctx, ["src"], /\.(ts|tsx|js|mjs)$/)) {
    if (ACCESS_WRAPPERS.includes(rel) && rel !== "src/lib/platform/access.ts")
      continue;
    const lines = codeLines(ctx.read(rel));
    for (const [i, { line, n }] of lines.entries()) {
      const fn = FUNCTION_DEF.exec(line);
      const variable = fn ? null : VARIABLE.exec(line);
      if (!fn && !variable) continue;
      if (variable) {
        let rhs = line.slice(variable.index + variable[0].length);
        // The value may start on the next lines.
        for (let k = i + 1; k < lines.length && k <= i + 3; k += 1) {
          if (/;\s*$/.test(rhs)) break;
          rhs += " " + lines[k].line;
        }
        if (!FUNCTION_VALUE.test(rhs) && !ACCESS_COMPARISON.test(rhs)) continue;
      }
      out.push(
        `${rel}:${n}: defines its own ${(fn ?? variable)[1]}; access is decided by the shared rules only. Import it from @/lib/access-rules (or @/lib/rbac) and delete the local definition`,
      );
    }
  }
  return out;
}
