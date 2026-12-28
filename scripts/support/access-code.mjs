/**
 * Block 31 of the frame check: no local access code (Dev #453).
 *
 * Who sees, uses or changes a thing is decided by its access list and by one
 * rule: `core/access-list` of platform-client, generated from
 * beyondles-shared. A Lab that decides for itself answers the same question
 * differently from every other product, and nobody notices until a person
 * sees what they should not.
 *
 * What fails:
 *  - no `src/lib/access/registry.ts` (which things carry a list) or no
 *    `src/lib/access/lab-principals.ts` (the groups only this Lab knows), or
 *    one of them past the shared package;
 *  - the OLD rule, reported per importing file: an import of
 *    `src/lib/access-rules.ts`, `src/lib/access-extra.ts`, `core/rules` or
 *    `core/share`, or of the old share blocks. A Lab in the middle of its
 *    move compares this list with its plan (docs/ACCESS-LISTS.md). The two
 *    old files themselves may lie there until the last step deletes them;
 *  - a DEFINITION of a name of the rule, old or new: `function levelOf`,
 *    `const canEdit = (...) =>`; a variable of such a name whose value
 *    compares the owner, a role or the organisation;
 *  - `...whereAccess(...)`, also through a variable: a spread puts the filter
 *    next to the query's own `OR`, and the later one wins. It belongs into
 *    `AND: [...]`.
 *
 * What passes: imports of `core/access-list` and calls, and a variable that
 * holds a status or the answer of the rule (`const canEdit = post.status ===
 * "DRAFT"`, `const canEdit = can(thing, orgId, caller, "change")`).
 */
import { codeFilesIn, codeLines, codeOnly, importsOf } from "./driver.mjs";

const RULE = "@/lib/platform-client/core/access-list";
export const REGISTRY = "src/lib/access/registry.ts";
export const LAB_PRINCIPALS = "src/lib/access/lab-principals.ts";

/** The names of `core/access-list` nobody defines again. `can` and `isPublic` are ordinary words, so they are left out. */
export const RULE_NAMES = [
  "levelOf",
  "levelOnAll",
  "canTrash",
  "canRestore",
  "canPurge",
  "inTrashView",
  "whereAccess",
  "matchKeys",
  "sqlAccess",
  "accessIds",
  "listPlan",
  "accessKeysOf",
  "writeAccess",
  "principalsOf",
  "callerFromClaims",
];

/** The names of the container rule before the lists. `resolvePersonAccess` stays in use, but only from the package. */
export const OLD_NAMES = [
  "canSee",
  "canEdit",
  "canManage",
  "visibleWhere",
  "visibilityWhere",
  "chooseContainer",
  "allowedVisibilities",
  "resolvePersonAccess",
];

/** The container rule itself: dead once nothing imports it. */
const OLD_FILES = ["src/lib/access-rules.ts", "src/lib/access-extra.ts"];
const OLD_MODULES =
  /^(?:@\/lib\/|(?:\.{1,2}\/)+(?:lib\/)?)(?:access-rules|access-extra|platform-client\/core\/(?:rules|share))(?:\.[jt]s)?$/;
const OLD_SHARE_BLOCKS = ["ShareDialog", "VisibilityPicker", "VisibilityBadge"];
const SHARE_IMPORT =
  /\bimport\s+(?:type\s+)?\{([^}]*)\}\s*from\s*["']@\/components\/share(?:\/index)?["']/g;

const NAMES = [...RULE_NAMES, ...OLD_NAMES].join("|");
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

const lineAt = (code, index) => code.slice(0, index).split("\n").length;

function requiredFindings(ctx) {
  const out = [];
  const fromRule = (code, name) =>
    new RegExp(`\\bimport\\s+(?:type\\s+)?\\{[^}]*\\b${name}\\b[^}]*\\}\\s*from\\s*["']${RULE}["']`).test(code);

  if (!ctx.exists(REGISTRY))
    out.push(`missing: ${REGISTRY}. It names every thing of the Lab that carries an access list (docs/ACCESS-LISTS.md)`);
  else {
    const code = codeOnly(ctx.read(REGISTRY));
    if (!fromRule(code, "defineAccessRegistry") || !/=\s*defineAccessRegistry\s*\(/.test(code))
      out.push(`${REGISTRY}: does not build the registry with defineAccessRegistry from ${RULE}; an object made by hand is not checked`);
  }

  if (!ctx.exists(LAB_PRINCIPALS))
    out.push(`missing: ${LAB_PRINCIPALS}. A Lab without groups of its own takes the template's file, which answers []`);
  else {
    const code = codeOnly(ctx.read(LAB_PRINCIPALS));
    if (!fromRule(code, "LabPrincipals") || !/\bexport\s+const\s+labPrincipals\s*:\s*LabPrincipals\s*=/.test(code))
      out.push(`${LAB_PRINCIPALS}: does not export \`labPrincipals: LabPrincipals\` with the type of ${RULE}`);
  }
  return out;
}

/** One finding per file: a Lab works through them file by file. */
function oldRuleFindings(rel, text) {
  const used = new Map();
  const note = (what, line) => used.set(what, Math.min(line, used.get(what) ?? line));
  for (const { spec, line } of importsOf(text)) if (spec !== null && OLD_MODULES.test(spec)) note(spec, line);
  const code = codeOnly(text);
  for (const m of code.matchAll(SHARE_IMPORT))
    for (const name of OLD_SHARE_BLOCKS)
      if (new RegExp(`\\b${name}\\b`).test(m[1])) note(`${name} of @/components/share`, lineAt(code, m.index));
  if (used.size === 0) return [];
  return [
    `${rel}:${Math.min(...used.values())}: still uses the old container rule (${[...used.keys()].join(", ")}); ask the access lists instead: openThing or requireThing (src/lib/access/load.ts) for one thing, whereAccess or listPlan (${RULE}) for a list, @/components/share/access on a page`,
  ];
}

/** `...whereAccess(` and a spread of a variable that holds its answer. */
function spreadFindings(rel, text) {
  const code = codeOnly(text);
  const held = [...code.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;]+)?=\s*(?:await\s+)?whereAccess\s*\(/g)].map(
    (m) => m[1].replace(/\$/g, "\\$"),
  );
  const spread = new RegExp(`\\.\\.\\.\\s*\\(?\\s*(?:whereAccess\\s*\\(|(?:${["(?!)", ...held].join("|")})(?![\\w$.(]))`, "g");
  return [...code.matchAll(spread)].map(
    (m) => `${rel}:${lineAt(code, m.index)}: spreads whereAccess into a filter; another OR in the same object replaces it and opens every row. Write AND: [whereAccess(...), { ... }]`,
  );
}

function definitionFindings(rel, text) {
  const out = [];
  const lines = codeLines(text);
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
      `${rel}:${n}: defines its own ${(fn ?? variable)[1]}; access is decided by the shared rule only. Import it from ${RULE} and delete the local definition`,
    );
  }
  return out;
}

/** The shared dialog and its button live here; they call the hook themselves. */
const SHARE_UI = "src/components/share/";

/**
 * The link of a notice that asks for a decision opens the dialog only where
 * `useAccessLink` is called (contract 24z.28, C24). The shared button does; a
 * dialog behind a button of the Lab's own has to.
 */
function accessLinkFindings(rel, text) {
  if (!rel.endsWith(".tsx") || rel.startsWith(SHARE_UI)) return [];
  const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  return /<AccessDialog\b/.test(code) && !/\buseAccessLink\s*\(/.test(code)
    ? [
        `${rel}: renders <AccessDialog> without useAccessLink(), so the link of a notice opens nothing; use <AccessButton> or call the hook (docs/FRAME.md section 3)`,
      ]
    : [];
}

export function accessCodeFindings(ctx) {
  const out = requiredFindings(ctx);
  for (const rel of codeFilesIn(ctx, ["src"], /\.(ts|tsx|js|mjs)$/)) {
    if (OLD_FILES.includes(rel)) continue;
    const text = ctx.read(rel);
    out.push(
      ...oldRuleFindings(rel, text),
      ...spreadFindings(rel, text),
      ...definitionFindings(rel, text),
      ...accessLinkFindings(rel, text),
    );
  }
  return out;
}
