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
 *  35b  src/server/services/platform-export-files.ts (Lab-owned) exports
 *       EXPORT_FILES; when it is not null the code filters by
 *       organisationId and reads through the Lab's storage service, never
 *       `fs` or `fetch` in this file.
 *
 *  35c  src/lib/public-paths.ts (Lab-owned) lists LAB_PUBLIC_PATHS as literal
 *       { path, reason } entries, no imports: each path starts with "/", is
 *       not "/" or "/api", has no wildcard, never sits at, below or above a
 *       frame path, and names its reason.
 *
 *  35k  src/lib/lab-error-codes.ts (Lab-owned) exports LAB_ERROR_CODES with
 *       literal `snake_case: status` entries, no imports; the status is 400,
 *       403, 409 or 422; a frame code is never listed again.
 *
 *  35e  src/lib/mcp/catalog.ts: legacy tool `aliases` are literal arrays of
 *       plain names (lowercase, digits, `_`), unique across the catalogue,
 *       never another tool's name and never carry their own scope or area.
 *  35d  src/lib/health-extra.ts (Lab-owned, public answer) stays cheap and
 *       says only state words: it exports labHealthFields, has no async code,
 *       no fetch, no import of the database, Prisma, a door or a generated
 *       client, and uses a setting only as a test (`Boolean(process.env.X)`,
 *       `process.env.X ? "ok" : ...`, `=== / !==`), never its value.
 *
 *  35f  src/lib/customer-domains.ts (Lab-owned) exports CUSTOMER_DOMAINS_ENABLED
 *       (false by default) and a synchronous isCustomerDomain(); when enabled
 *       it filters by a `verified` flag. Only the middleware imports
 *       src/lib/request-host.ts.
 *  35g  src/lib/lab.ts LAB_DEV_PORT equals the package.json dev port.
 *  35h  src/lib/bearer-verifiers.ts (Lab-owned) lists BEARER_VERIFIERS as
 *       calls of oauthDoorVerifier / suiteSessionVerifier only, with the keys
 *       name, door, doors, scopes and nothing inline (no function, arrow,
 *       class, fetch, setting, spread, no "*"); a `door` comes from a Lab
 *       module built with createOAuthDoor from @/lib/oauth-door. No other Lab
 *       file uses the verifier factories, so no verifier exists elsewhere.
 *  35i  src/lib/lab-platform-routes.ts (Lab-owned) lists literal
 *       { id, keyVariable, reason } entries; every listed id has
 *       src/app/api/lab-platform/<id>/route.ts and every such route is
 *       listed; each exported handler starts with checkLabPlatformKey(request,
 *       "<id>"); the route never opens the machine door; every key variable
 *       is LAB_PLATFORM_<NAME>_KEY, unique, and in .env.example.
 *  35s  src/lib/customer-colour-names.ts (Lab-owned) maps legacy colour
 *       names to hex as literal entries, read only by customer-colour.ts.
 *  35j  A Lab file that answers 401 never decides it from getSession() or
 *       verifySuiteToken(): those say `null` for "signed out" AND for "the
 *       Suite could not be asked". It uses getSessionState() /
 *       verifySuiteTokenState() and answers 503 on `unavailable`.
 *
 * Text rules on purpose (no parser): comments are blanked first, so a
 * comment may NAME a rule. A finding names the file and the rule.
 */

import { codeOnly, importsOf } from "./driver.mjs";

/** Files allowed to read the Authorization header. Generated doors are read-only copies. */
const AUTHORIZATION_READERS = new Set(["src/lib/credential.ts"]);
const GENERATED = /^src\/lib\/(?:doors|tool-door|platform-client|brain-client|notifications)\//;
const READS_AUTHORIZATION = [
  /\.get\(\s*["'`]authorization["'`]\s*\)/i,
  // The name kept in a variable or used as an index: `const H = "authorization"`, `x["authorization"]`.
  /(?:=|\[)\s*["'`]authorization["'`]/i,
  // Every header at once: a request's headers (`x.headers`, `headers()` of
  // next/headers, `new Headers(...)`) dumped or iterated. A plain variable
  // that is merely named `headers` (CSV column names) is not one; an alias
  // of real headers is resolved in credentialReaderFindings.
  /fromEntries\(\s*(?:await\s+)?(?:[\w.]*\.headers\b|headers\s*\(\s*\)|new\s+Headers\b)/i,
  /(?:\.headers|\bheaders\s*\(\s*\))\s*\.\s*(?:entries|forEach|keys|values)\s*\(/i,
  // Spread of a request's headers (`...request.headers`, `[...req.headers]`);
  // a record such as `...error.headers` is an answer's own and passes.
  /\.\.\.\s*(?:\w*req\w*|r)\.headers\b/i,
];

/**
 * A variable that holds real request headers (`const h = request.headers`,
 * `const h = await headers()`, `const h = new Headers(...)`,
 * `const { headers } = request`) and is then dumped or iterated.
 */
function iteratesHeaderAlias(code) {
  const names = new Set();
  for (const m of code.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:await\s+)?(?:[\w$.]+\.headers\b|headers\s*\(\s*\)|new\s+Headers\b)/g))
    names.add(m[1]);
  for (const m of code.matchAll(/\b(?:const|let|var)\s*\{[^}]*\bheaders\b(?:\s*:\s*([A-Za-z_$][\w$]*))?[^}]*\}\s*=/g))
    names.add(m[1] ?? "headers");
  for (const name of names) {
    const n = name.replace(/\$/g, "\\$");
    if (new RegExp(String.raw`(?<![\w$.])${n}\s*\.\s*(?:entries|forEach|keys|values)\s*\(|fromEntries\(\s*${n}\b|\[\s*\.\.\.\s*${n}\b|\bof\s+${n}\b`).test(code))
      return true;
  }
  return false;
}

/** 35a: nobody but src/lib/credential.ts reads Authorization. */
export function credentialReaderFindings(files) {
  const out = [];
  for (const { rel, text } of files) {
    if (!rel.startsWith("src/") || AUTHORIZATION_READERS.has(rel) || GENERATED.test(rel)) continue;
    const code = codeOnly(text);
    if (READS_AUTHORIZATION.some((re) => re.test(code)) || iteratesHeaderAlias(code))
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
  // Destructuring or a short name for the environment would hide every later use.
  if (/process\.env(?!\s*(?:\.\w|\[))/.test(code))
    out.push(`${HEALTH_EXTRA}: uses process.env other than process.env.NAME (destructured or aliased); report a state word, never a setting's value ${why}`);
  for (const match of code.matchAll(ENV_USE)) {
    const before = code.slice(Math.max(0, match.index - 8), match.index);
    const after = code.slice(match.index + match[0].length, match.index + match[0].length + 6);
    if (/Boolean\(\s*$/.test(before) || /^\s*(?:\?(?![?.])|===|!==)/.test(after)) continue;
    out.push(`${HEALTH_EXTRA}: returns or passes on the value of ${match[0]}; report a state word, never a setting's value ${why}`);
  }
  return out;
}

const PUBLIC_PATHS_FILE = "src/lib/public-paths.ts";
/** Frame ground: a Lab path may be neither at, below nor above one of these. */
const RESERVED_PATHS = [
  "/_next",
  "/favicon.ico",
  "/icon.png",
  "/apple-icon.png",
  "/icon-maskable.png",
  "/api/health",
  "/api/v1",
  "/api/mcp",
  "/api/platform",
  "/api/platform-notifications",
  "/api/lab-platform",
  "/api/embed-policy",
  "/kein-zugriff",
  // Frame pages under src/app/(app): the signed-in settings page.
  "/settings",
  "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-protected-resource",
  "/oauth/register",
  "/oauth/token",
  "/oauth/revoke",
];
const ENTRY = /\{\s*path\s*:\s*(["'`])([^"'`]*)\1\s*,\s*reason\s*:\s*(["'`])([^"'`]*)\3\s*(?:,\s*methods\s*:\s*\[([^\]]*)\]\s*)?(?:,\s*rewriteTo\s*:\s*(["'`])([^"'`]*)\6\s*)?(?:,\s*embed\s*:\s*([A-Za-z0-9_"'`]+)\s*)?,?\s*\}/g;

function segmentOverlap(a, b) {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/** 35c: the Lab's public paths stay narrow and never touch frame ground. */
export function publicPathFindings(files) {
  const file = files.find((f) => f.rel === PUBLIC_PATHS_FILE);
  if (!file) return [];
  const code = codeOnly(file.text);
  const why = "(docs/FRAME.md 7c, check 35c)";
  const out = [];
  if (/^\s*import\b|\brequire\s*\(/m.test(code)) out.push(`${PUBLIC_PATHS_FILE}: imports code; the list stays a plain constant ${why}`);
  if (!/export\s+const\s+LAB_PUBLIC_PATHS\b/.test(code)) out.push(`${PUBLIC_PATHS_FILE}: does not export LAB_PUBLIC_PATHS ${why}`);
  // Count entries, not the type annotation `{ path: string; ... }`.
  const listed = (code.match(/\bpath\s*:(?!\s*string\b)/g) ?? []).length;
  let parsed = 0;
  for (const m of code.matchAll(ENTRY)) {
    parsed += 1;
    const path = m[2];
    const reason = m[4].trim();
    const name = `"${path}"`;
    if (!path.startsWith("/")) out.push(`${PUBLIC_PATHS_FILE}: ${name} must start with "/" ${why}`);
    else if (path === "/") out.push(`${PUBLIC_PATHS_FILE}: ${name} opens the root, so every page ${why}`);
    else if (/[*?()[\]{}+\\$^]|:\w/.test(path)) out.push(`${PUBLIC_PATHS_FILE}: ${name} holds a wildcard or pattern; list literal paths ${why}`);
    else if (/\/\.|\/\//.test(path))
      out.push(`${PUBLIC_PATHS_FILE}: ${name} has a segment that starts with a dot or an empty segment ("//") ${why}`);
    else if (/\.[^/]*\//.test(path) || /\.[^.]*\./.test(path) || /\.$/.test(path))
      out.push(`${PUBLIC_PATHS_FILE}: ${name} has a dot outside one extension of its last segment ${why}`);
    else {
      const bare = path.replace(/\/+$/, "");
      if (bare === "/api" || RESERVED_PATHS.some((r) => segmentOverlap(bare, r)))
        out.push(`${PUBLIC_PATHS_FILE}: ${name} is at, below or above a frame path ${why}`);
    }
    if (!reason) out.push(`${PUBLIC_PATHS_FILE}: ${name} has no reason ${why}`);
    const methods = m[5] === undefined ? null : m[5].split(",").map((x) => x.trim()).filter(Boolean);
    if (methods && (methods.length !== 1 || !/^["'`]POST["'`]$/.test(methods[0])))
      out.push(`${PUBLIC_PATHS_FILE}: ${name} names methods other than ["POST"]; a public GET is a plain entry ${why}`);
    if (m[7] !== undefined) {
      const target = m[7].replace(/\/+$/, "");
      if (!methods) out.push(`${PUBLIC_PATHS_FILE}: ${name} has rewriteTo without methods: ["POST"] ${why}`);
      // The target is a dedicated route below /api/public/ (security review, round 6):
      // never any other Lab route, never the entry's own path, never "//".
      if (!/^\/api\/public(\/[a-z0-9][a-z0-9_-]*)+$/.test(target) || target === path.replace(/\/+$/, ""))
        out.push(`${PUBLIC_PATHS_FILE}: ${name} rewrites to "${m[7]}", which is not a dedicated literal route below /api/public/ ${why}`);
    }
    if (m[8] !== undefined) {
      // An embed page (round 6): a public GET page that a customer's site may
      // frame, with frame-ancestors from src/lib/embed-policy.ts. Never a
      // route, never with methods or a rewrite.
      if (m[8] !== "true") out.push(`${PUBLIC_PATHS_FILE}: ${name} has embed: ${m[8]}; write embed: true or leave it out ${why}`);
      if (methods || m[7] !== undefined)
        out.push(`${PUBLIC_PATHS_FILE}: ${name} is an embed page with methods or rewriteTo; an embed page is a plain GET page ${why}`);
      if (/^\/api(\/|$)/.test(path)) out.push(`${PUBLIC_PATHS_FILE}: ${name} is an embed entry under /api; embed is for pages ${why}`);
    }
  }
  if (parsed !== listed)
    out.push(`${PUBLIC_PATHS_FILE}: write each entry as { path: "/...", reason: "..." } with literal strings ${why}`);
  return out;
}

const EXPORT_FILES_FILE = "src/server/services/platform-export-files.ts";

/** 35b: Lab export files stay scoped to one organisation and go through storage. */
export function exportFilesFindings(files) {
  const file = files.find((f) => f.rel === EXPORT_FILES_FILE);
  if (!file) return [];
  const code = codeOnly(file.text);
  const why = "(docs/FRAME.md 7c, check 35b)";
  const out = [];
  const decl = code.match(/export\s+const\s+EXPORT_FILES\b[^=]*=\s*([^;\n]*)/);
  if (!decl) return [`${EXPORT_FILES_FILE}: does not export EXPORT_FILES ${why}`];
  if (decl[1].trim() === "null") return out;
  // Every query names the organisation in its own where, and nothing inverts or
  // widens the filter. A text rule cannot prove the filter, so the frame route
  // also drops every yielded file whose organisationId differs.
  if (/\bnot\s*:|\bNOT\s*:|\bOR\s*:|\$queryRaw|\$executeRaw/.test(code))
    out.push(`${EXPORT_FILES_FILE}: uses not, NOT, OR or raw SQL; filter plainly by organisationId ${why}`);
  const queries = queryCalls(code);
  if (queries.length === 0) out.push(`${EXPORT_FILES_FILE}: EXPORT_FILES does not filter by organisationId ${why}`);
  for (const args of queries)
    if (!/where\s*:\s*\{[^}]*\borganisationId\b(?:\s*[,}]|\s*:\s*organisationId\b)/.test(args))
      out.push(`${EXPORT_FILES_FILE}: a query does not filter by organisationId in its own where ${why}`);
  if (/from\s+["'`](?:node:)?fs(?:\/promises)?["'`]|require\(\s*["'`](?:node:)?fs/.test(code))
    out.push(`${EXPORT_FILES_FILE}: reads the file system directly; use the Lab's storage service ${why}`);
  if (/\bfetch\s*\(/.test(code)) out.push(`${EXPORT_FILES_FILE}: calls fetch directly; use the Lab's storage service ${why}`);
  return out;
}

/** The argument text of every Prisma read call (balanced parentheses). */
function queryCalls(code) {
  const out = [];
  for (const m of code.matchAll(/\.(?:findMany|findFirst|findUnique|findFirstOrThrow|findUniqueOrThrow|groupBy|aggregate)\s*\(/g)) {
    let depth = 1;
    let i = m.index + m[0].length;
    const start = i;
    for (; i < code.length && depth > 0; i += 1) {
      if (code[i] === "(") depth += 1;
      else if (code[i] === ")") depth -= 1;
    }
    out.push(code.slice(start, i - 1));
  }
  return out;
}

const CATALOG_FILE ="src/lib/mcp/catalog.ts";
const ALIAS_NAME = /^[a-z][a-z0-9_]{1,63}$/;

/** 35e: legacy tool aliases stay plain names that inherit everything from their tool. */
export function toolAliasFindings(files) {
  const file = files.find((f) => f.rel === CATALOG_FILE);
  if (!file) return [];
  const why = "(docs/FRAME.md 7c, check 35e)";
  const code = file.text;
  const out = [];
  const toolNames = new Set(
    [...code.matchAll(/\bname\s*:\s*`\$\{TOOL_PREFIX\}([a-z0-9_]+)`/g)].map((m) => m[1]),
  );
  // At run time tools carry the Lab prefix; an alias may equal neither form.
  const labKey = files
    .find((f) => f.rel === "src/lib/lab.ts")
    ?.text.match(/export\s+const\s+LAB_KEY\s*=\s*["']([a-z0-9]+)["']/)?.[1];
  const fullNames = new Set([...toolNames].map((n) => `${labKey ?? ""}_${n}`));
  const seen = new Set();
  for (const m of code.matchAll(/\baliases\s*:\s*\[([^\]]*)\]/g)) {
    const body = m[1];
    if (/[{}]|\bscopes?\b|\barea\b/.test(body)) {
      out.push(`${CATALOG_FILE}: an alias carries its own scope or area; an alias inherits its tool's ${why}`);
      continue;
    }
    const items = body.split(",").map((x) => x.trim()).filter(Boolean);
    for (const item of items) {
      const lit = item.match(/^(["'])([^"'`]*)\1$/);
      if (!lit) {
        out.push(`${CATALOG_FILE}: alias ${item} is not a plain string literal ${why}`);
        continue;
      }
      const name = lit[2];
      if (!ALIAS_NAME.test(name)) out.push(`${CATALOG_FILE}: alias "${name}" is not lowercase letters, digits and _ ${why}`);
      if (seen.has(name)) out.push(`${CATALOG_FILE}: alias "${name}" is listed twice ${why}`);
      if (toolNames.has(name) || fullNames.has(name)) out.push(`${CATALOG_FILE}: alias "${name}" is another tool's name ${why}`);
      seen.add(name);
    }
  }
  // A legacy tool kept as its own entry names the tool it stands for in
  // `legacyOf`: one literal name of a tool of this file, nothing computed
  // (run-time rules: src/lib/mcp/legacy-tools.ts, legacyToolProblems).
  const literalNames = new Set([...code.matchAll(/\bname\s*:\s*["']([a-z0-9_]+)["']/g)].map((m) => m[1]));
  for (const m of code.matchAll(/\blegacyOf\s*:\s*(`[^`\n]*`|"[^"\n]*"|'[^'\n]*'|[^,\n}]+)/g)) {
    const raw = m[1].trim();
    const prefixed = raw.match(/^`\$\{TOOL_PREFIX\}([a-z0-9_]+)`$/);
    const literal = raw.match(/^(["'])([a-z0-9_]+)\1$/);
    if (!prefixed && !literal) {
      out.push(`${CATALOG_FILE}: legacyOf ${raw} is not one literal tool name ${why}`);
      continue;
    }
    const known = prefixed ? toolNames.has(prefixed[1]) : literalNames.has(literal[2]) || fullNames.has(literal[2]);
    if (!known) out.push(`${CATALOG_FILE}: legacyOf ${raw} names no tool of this catalogue ${why}`);
  }
  return out;
}

const LAB_FILE = "src/lib/lab.ts";

/** 35g: the MCP self-call's dev fallback port equals the dev script's port. */
export function devPortFindings(files, pkg) {
  const why = "(docs/FRAME.md 7c, check 35g)";
  const file = files.find((f) => f.rel === LAB_FILE);
  if (!file) return [`missing ${LAB_FILE} ${why}`];
  const declared = file.text.match(/export\s+const\s+LAB_DEV_PORT\s*=\s*(\d{2,5})\s*;/)?.[1];
  if (!declared) return [`${LAB_FILE}: export const LAB_DEV_PORT = <number>; is missing ${why}`];
  const dev = pkg?.scripts?.dev ?? "";
  const script = dev.match(/(?:-p|--port)[\s=]+(\d{2,5})/)?.[1];
  if (!script) return [`package.json "dev" names no port (next dev -p <port>) ${why}`];
  if (script !== declared)
    return [`${LAB_FILE}: LAB_DEV_PORT ${declared} differs from package.json "dev" port ${script}; the MCP self-call would hit another Lab ${why}`];
  return [];
}

const CUSTOMER_DOMAINS = "src/lib/customer-domains.ts";
const HOST_HELPER = "src/lib/request-host.ts";

/**
 * 35f: customer domains stay off, or match only verified domains, and only
 * the middleware and the frame helper ever touch the host.
 */
export function customerDomainFindings(files) {
  const why = "(docs/FRAME.md 7c, check 35f)";
  const out = [];
  const file = files.find((f) => f.rel === CUSTOMER_DOMAINS);
  if (!file) return [`missing ${CUSTOMER_DOMAINS} ${why}`];
  const code = codeOnly(file.text);
  const flag = code.match(/export\s+const\s+CUSTOMER_DOMAINS_ENABLED\s*=\s*(true|false)\s*;/)?.[1];
  if (!flag) out.push(`${CUSTOMER_DOMAINS}: export const CUSTOMER_DOMAINS_ENABLED = true | false; is missing ${why}`);
  if (!/export\s+function\s+isCustomerDomain\s*\(/.test(code))
    out.push(`${CUSTOMER_DOMAINS}: does not export a synchronous function isCustomerDomain() ${why}`);
  if (/\bawait\b|\bfetch\s*\(|from\s+["'][^"']*(?:prisma|\/db|doors|platform-client|brain-client)/.test(code))
    out.push(`${CUSTOMER_DOMAINS}: runs in the middleware; no await, fetch, database or door ${why}`);
  // A property read of a listed entry (`d.verified`); a bare variable named
  // verified is no filter. tests/unit/customer-domains.test.ts also calls
  // isCustomerDomain() with an unlisted host and expects false.
  if (flag === "true" && !/\.\s*verified\b/.test(code))
    out.push(`${CUSTOMER_DOMAINS}: CUSTOMER_DOMAINS_ENABLED is true but isCustomerDomain() does not filter by a verified flag ${why}`);
  const fromDb = code.match(/export\s+const\s+CUSTOMER_DOMAINS_FROM_DATABASE\b[^=]*=\s*([^;\n]+)/)?.[1]?.trim();
  if (fromDb !== undefined && fromDb !== "true" && fromDb !== "false")
    out.push(`${CUSTOMER_DOMAINS}: CUSTOMER_DOMAINS_FROM_DATABASE is not the literal true or false ${why}`);
  for (const f of files) {
    if (f.rel === HOST_HELPER || f.rel === "src/middleware.ts" || GENERATED.test(f.rel)) continue;
    if (f.rel !== "src/lib/customer-host.ts" && /^src\//.test(f.rel) && /["'`]x-lab-host["'`]/i.test(f.text))
      out.push(`${f.rel}: reads x-lab-host itself; resolve a customer domain only with resolveCustomerHost() from src/lib/customer-host.ts ${why}`);
    if (/from\s+["']@\/lib\/request-host["']/.test(codeOnly(f.text)))
      out.push(`${f.rel}: imports request-host; only the middleware recognises a customer domain, never a callback, mail or address ${why}`);
  }
  return out;
}

const BEARER_FILE = "src/lib/bearer-verifiers.ts";
const BEARER_FRAME = new Set(["src/lib/bearer-door.ts", "src/lib/credential.ts", "src/lib/api-auth.ts", BEARER_FILE]);
const FACTORIES = ["oauthDoorVerifier", "suiteSessionVerifier"];
const BEARER_KEYS = new Set(["name", "door", "doors", "scopes"]);
const BEARER_FORBIDDEN = [
  [/=>/, "an arrow function"],
  [/\bfunction\b/, "a function"],
  [/\b(?:async|await)\b/, "async code"],
  [/\bclass\b/, "a class"],
  [/\bnew\s+[A-Z]/, "a constructed object"],
  [/\bfetch\s*\(/, "fetch"],
  [/process\.env/, "a setting"],
  [/\b(?:matches|verify|verifyBearer|kind)\s*:/, "an inline verifier part"],
  [/["'`]\*["'`]/, 'the scope "*"'],
  [/\.\.\./, "a spread"],
];

/** Top-level elements of the array literal after `<name> ... = [`, or null. */
function arrayElements(code, name) {
  const start = code.search(new RegExp(`\\b${name}\\b[^=;]*=\\s*\\[`));
  if (start < 0) return null;
  let i = code.indexOf("[", code.indexOf("=", start)) + 1;
  const out = [];
  let depth = 0;
  let current = "";
  for (; i < code.length; i++) {
    const c = code[i];
    if (depth === 0 && c === "]") break;
    if ("([{".includes(c)) depth++;
    if (")]}".includes(c)) depth--;
    if (depth === 0 && c === ",") {
      if (current.trim()) out.push(current.trim());
      current = "";
    } else current += c;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

/** 35h: extra Bearer tokens only through the frame's two verifiers. */
export function bearerVerifierFindings(files) {
  const why = "(docs/FRAME.md 7c, check 35h)";
  const out = [];
  for (const f of files) {
    if (BEARER_FRAME.has(f.rel) || GENERATED.test(f.rel) || !f.rel.startsWith("src/")) continue;
    if (/\b(?:oauthDoorVerifier|suiteSessionVerifier|selectVerifier)\b/.test(codeOnly(f.text)))
      out.push(`${f.rel}: uses the bearer verifier factories; register verifiers only in ${BEARER_FILE} ${why}`);
  }
  const file = files.find((f) => f.rel === BEARER_FILE);
  if (!file) return out;
  const code = codeOnly(file.text);
  if (!/export\s+const\s+BEARER_VERIFIERS\b/.test(code)) {
    out.push(`${BEARER_FILE}: does not export BEARER_VERIFIERS ${why}`);
    return out;
  }
  for (const [re, what] of BEARER_FORBIDDEN)
    if (re.test(code)) out.push(`${BEARER_FILE}: contains ${what}; only factory calls from @/lib/bearer-door belong here ${why}`);
  const imports = new Map();
  for (const m of code.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+["']([^"']+)["']/g))
    for (const n of m[1].split(",").map((x) => x.trim().split(/\s+as\s+/).pop()).filter(Boolean)) imports.set(n, m[2]);
  const elements = arrayElements(code, "BEARER_VERIFIERS");
  if (elements === null) out.push(`${BEARER_FILE}: BEARER_VERIFIERS is not a literal list ${why}`);
  for (const el of elements ?? []) {
    const call = /^(\w+)\s*\(\s*\{([\s\S]*)\}\s*\)$/.exec(el);
    if (!call || !FACTORIES.includes(call[1])) {
      out.push(`${BEARER_FILE}: entry "${el.slice(0, 40)}" is not a call of ${FACTORIES.join(" or ")} ${why}`);
      continue;
    }
    for (const k of call[2].matchAll(/(?:^|[,{])\s*(\w+)\s*:/g))
      if (!BEARER_KEYS.has(k[1]))
        out.push(`${BEARER_FILE}: ${call[1]} has the key "${k[1]}"; allowed are ${[...BEARER_KEYS].join(", ")} ${why}`);
    if (!/\bscopes\s*:\s*\[/.test(call[2])) out.push(`${BEARER_FILE}: ${call[1]} names no literal scopes list ${why}`);
    if (call[1] === "oauthDoorVerifier") {
      const door = /\bdoor\s*:\s*(\w+)/.exec(call[2])?.[1];
      const from = door ? imports.get(door) : undefined;
      const rel = from?.startsWith("@/") ? `src/${from.slice(2)}` : null;
      const mod = rel ? files.find((f) => f.rel === `${rel}.ts` || f.rel === `${rel}/index.ts`) : undefined;
      const modCode = mod ? codeOnly(mod.text) : "";
      if (!mod || !/from\s+["']@\/lib\/oauth-door["']/.test(modCode) || !/\bcreateOAuthDoor\s*\(/.test(modCode))
        out.push(
          `${BEARER_FILE}: the door of oauthDoorVerifier must be imported from a Lab module that builds it with createOAuthDoor from @/lib/oauth-door ${why}`,
        );
    }
  }
  return out;
}

const PLATFORM_ROUTES_FILE = "src/lib/lab-platform-routes.ts";
const PLATFORM_ROUTE_DIR = /^src\/app\/api\/lab-platform\/([^/]+)\/route\.ts$/;
const PLATFORM_ENTRY =
  /^\{\s*id\s*:\s*(["'`])([^"'`]*)\1\s*,\s*keyVariable\s*:\s*(["'`])([^"'`]*)\3\s*,\s*reason\s*:\s*(["'`])([^"'`]*)\5\s*,?\s*\}$/;

/** 35i: routes for platform-wide callers stay listed, keyed and outside the machine door. */
export function labPlatformRouteFindings(files, envExample = "") {
  const why = "(docs/FRAME.md 7c, check 35i)";
  const out = [];
  const listFile = files.find((f) => f.rel === PLATFORM_ROUTES_FILE);
  const routes = files.filter((f) => PLATFORM_ROUTE_DIR.test(f.rel));
  const entries = [];
  if (listFile) {
    const code = codeOnly(listFile.text);
    if (/\bimport\b/.test(code)) out.push(`${PLATFORM_ROUTES_FILE}: imports something; the list is literal ${why}`);
    const elements = arrayElements(code, "LAB_PLATFORM_ROUTES");
    if (elements === null) out.push(`${PLATFORM_ROUTES_FILE}: does not define LAB_PLATFORM_ROUTES as a literal list ${why}`);
    for (const el of elements ?? []) {
      const m = PLATFORM_ENTRY.exec(el);
      if (!m) {
        out.push(`${PLATFORM_ROUTES_FILE}: entry "${el.slice(0, 40)}" is not a literal { id, keyVariable, reason } ${why}`);
        continue;
      }
      entries.push({ id: m[2], keyVariable: m[4], reason: m[6] });
    }
  }
  const ids = new Set();
  const vars = new Set();
  for (const e of entries) {
    if (!/^[a-z][a-z0-9-]{1,31}$/.test(e.id)) out.push(`${PLATFORM_ROUTES_FILE}: id "${e.id}" must be lower case, digits and "-" ${why}`);
    if (ids.has(e.id)) out.push(`${PLATFORM_ROUTES_FILE}: id "${e.id}" listed twice ${why}`);
    ids.add(e.id);
    if (!/^LAB_PLATFORM_[A-Z0-9_]+_KEY$/.test(e.keyVariable))
      out.push(`${PLATFORM_ROUTES_FILE}: key variable "${e.keyVariable}" must be LAB_PLATFORM_<NAME>_KEY ${why}`);
    if (vars.has(e.keyVariable)) out.push(`${PLATFORM_ROUTES_FILE}: key variable "${e.keyVariable}" used twice; one key per route ${why}`);
    vars.add(e.keyVariable);
    if (e.reason.trim().length < 10) out.push(`${PLATFORM_ROUTES_FILE}: "${e.id}" names no reason ${why}`);
    if (!new RegExp(`^${e.keyVariable}=`, "m").test(envExample))
      out.push(`.env.example: ${e.keyVariable} (platform route "${e.id}") is missing ${why}`);
    if (!routes.some((r) => PLATFORM_ROUTE_DIR.exec(r.rel)[1] === e.id))
      out.push(`${PLATFORM_ROUTES_FILE}: "${e.id}" has no route src/app/api/lab-platform/${e.id}/route.ts ${why}`);
  }
  for (const r of routes) {
    const id = PLATFORM_ROUTE_DIR.exec(r.rel)[1];
    const code = codeOnly(r.text);
    if (!ids.has(id)) out.push(`${r.rel}: platform route not listed in ${PLATFORM_ROUTES_FILE} ${why}`);
    if (/\b(?:openMachineDoor|requireApiKey|readCredential)\b/.test(code))
      out.push(`${r.rel}: a platform route never opens the machine door ${why}`);
    if (/export\s+(?:const|let|var)\s+(?:GET|POST|PUT|PATCH|DELETE)\b|export\s*\{/.test(code))
      out.push(`${r.rel}: write each handler as "export async function <METHOD>" so its first statement can be checked ${why}`);
    const handlers = [...code.matchAll(/export\s+(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE)\s*\(([^)]*)\)[^{]*\{\s*([^;]*;)/g)];
    for (const h of handlers) {
      const param = /^\s*(\w+)/.exec(h[2])?.[1] ?? "request";
      const first = new RegExp(`checkLabPlatformKey\\(\\s*${param}\\s*,\\s*["'\`]${id}["'\`]\\s*\\)`);
      if (!first.test(h[3])) out.push(`${r.rel}: ${h[1]} does not start with checkLabPlatformKey(${param}, "${id}") ${why}`);
    }
  }
  for (const f of files) {
    if (f.rel === "src/lib/lab-platform-door.ts" || PLATFORM_ROUTE_DIR.test(f.rel) || !f.rel.startsWith("src/")) continue;
    if (/\bcheckLabPlatformKey\b/.test(codeOnly(f.text)))
      out.push(`${f.rel}: uses checkLabPlatformKey outside src/app/api/lab-platform/ ${why}`);
  }
  return out;
}

const SESSION_FRAME = new Set([
  "src/lib/auth.ts",
  "src/lib/rbac.ts",
  "src/lib/bearer-door.ts",
  "src/lib/api-auth.ts",
  "src/app/not-found.tsx",
]);
const NULL_SESSION_CALL = /\b(?:getSession|verifySuiteToken)\s*\(/;
const ANSWERS_401 = /\bstatus\s*:\s*401\b|\(\s*401\s*,|\bstatus\s*===?\s*401\b/;

/**
 * True when no getSession()/verifySuiteToken() result can decide anything:
 * every call is either `(await call(...))?.` / `?? `, or `const X = await
 * call(...)` whose every later use is `X?.` or `X ??`. Such a file reads the
 * session for display only, so its 401 comes from elsewhere (35j).
 */
function displayOnlySessionReads(code) {
  const calls = [...code.matchAll(/\b(?:getSession|verifySuiteToken)\s*\(/g)];
  const names = new Set();
  for (const m of calls) {
    const before = code.slice(0, m.index);
    const assigned = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*await\s*$/.exec(before);
    if (assigned) {
      names.add(assigned[1]);
      continue;
    }
    const after = code.slice(m.index);
    const inline = /^\w+\s*\([^()]*\)\s*\)\s*(?:\?\.|\?\?)/.test(after) && /\(\s*await\s*$/.test(before);
    if (!inline) return false;
  }
  for (const name of names) {
    const uses = [...code.matchAll(new RegExp(String.raw`(?<![\w$.])${name.replace(/\$/g, "\\$")}(?![\w$])`, "g"))];
    for (const u of uses) {
      const rest = code.slice(u.index + name.length);
      const declaration = /(?:const|let|var)\s+$/.test(code.slice(0, u.index));
      if (!declaration && !/^\s*(?:\?\.|\?\?)/.test(rest)) return false;
    }
  }
  return true;
}

/** 35j: "the Suite could not be asked" never becomes a 401. */
export function sessionStateFindings(files) {
  const out = [];
  for (const { rel, text } of files) {
    if (!rel.startsWith("src/") || SESSION_FRAME.has(rel) || GENERATED.test(rel)) continue;
    const code = codeOnly(text);
    if (NULL_SESSION_CALL.test(code) && ANSWERS_401.test(code) && !displayOnlySessionReads(code))
      out.push(
        `${rel}: answers 401 from getSession()/verifySuiteToken(), which also say null when the Suite could not be asked; use getSessionState()/verifySuiteTokenState() and answer 503 on "unavailable" (docs/FRAME.md 7c, check 35j)`,
      );
  }
  return out;
}

const LAB_ERROR_FILE = "src/lib/lab-error-codes.ts";
const LAB_ERROR_STATUSES = new Set([400, 403, 409, 422, 503]);
/** Codes of the frame (service-errors.ts and api-errors.ts): never listed again by a Lab. */
const FRAME_ERROR_CODES = new Set([
  "not_found", "forbidden", "invalid_request", "conflict", "container_required", "unauthorized",
  "key_owner_no_access", "key_revoked", "person_gone", "key_check_unavailable", "ambiguous_credential",
  "token_check_unavailable", "rate_limited", "payload_too_large", "no_product_access", "lab_not_released",
  "release_check_unavailable", "insufficient_scope", "worker_only", "not_configured", "mcp_disabled",
  "internal_error", "http_error", "maintenance", "key_frozen", "key_audience_ended",
]);

/** 35k: a Lab's own stable error codes stay a literal, narrow list. */
export function labErrorCodeFindings(files) {
  const file = files.find((f) => f.rel === LAB_ERROR_FILE);
  if (!file) return [];
  const why = "(docs/FRAME.md 7c, check 35k)";
  const code = codeOnly(file.text);
  const out = [];
  if (/^\s*import\b|\brequire\s*\(|\bimport\s*\(/m.test(code)) out.push(`${LAB_ERROR_FILE}: imports code; the list has no imports ${why}`);
  const block = /export\s+const\s+LAB_ERROR_CODES\s*=\s*\{([^}]*)\}/.exec(code);
  if (!block) {
    out.push(`${LAB_ERROR_FILE}: does not export LAB_ERROR_CODES as an object literal ${why}`);
    return out;
  }
  for (const raw of block[1].split(",")) {
    const entry = raw.trim();
    if (!entry) continue;
    const m = /^["']?([A-Za-z0-9_$]+)["']?\s*:\s*(.+)$/.exec(entry);
    if (!m) {
      out.push(`${LAB_ERROR_FILE}: entry "${entry}" is not "name: status" ${why}`);
      continue;
    }
    const [, name, value] = m;
    if (!/^[a-z][a-z0-9_]{2,48}$/.test(name)) out.push(`${LAB_ERROR_FILE}: code "${name}" is not snake_case (3 to 49 characters) ${why}`);
    if (FRAME_ERROR_CODES.has(name.toLowerCase())) out.push(`${LAB_ERROR_FILE}: code "${name}" is a frame code; a Lab never lists it again ${why}`);
    if (!/^\d+$/.test(value.trim())) out.push(`${LAB_ERROR_FILE}: status of "${name}" is not a literal number ${why}`);
    else if (!LAB_ERROR_STATUSES.has(Number(value.trim())))
      out.push(`${LAB_ERROR_FILE}: status ${value.trim()} of "${name}" is not allowed; use 400, 403, 409, 422 or 503 ${why}`);
  }
  const choice = /export\s+const\s+LAB_CONTAINER_REQUIRED_CODE\b[^=]*=\s*([^;\n]+)/.exec(file.text);
  if (choice && !/^["'](invalid_request|container_required)["']$/.test(choice[1].trim()))
    out.push(`${LAB_ERROR_FILE}: LAB_CONTAINER_REQUIRED_CODE is not the literal "invalid_request" or "container_required" ${why}`);
  return out;
}

/**
 * Check 35l (docs/FRAME.md 7c): src/lib/describe-extra.ts holds the Lab's extra
 * rights for /api/mcp/describe as synchronous predicates. Only a type import
 * from @/lib/api-auth, no async, fetch or process.env, and only the describe
 * route reads TOOL_EXTRA_RIGHTS, so a rule can never grant anything elsewhere.
 */
const DESCRIBE_EXTRA = "src/lib/describe-extra.ts";
const DESCRIBE_ROUTE = "src/app/api/mcp/describe/route.ts";

export function describeExtraFindings(files) {
  const why = "(docs/FRAME.md 7c, check 35l)";
  const out = [];
  const file = files.find((f) => f.rel === DESCRIBE_EXTRA);
  if (file) {
    for (const { spec, typeOnly, line } of importsOf(file.text)) {
      if (spec === "@/lib/api-auth" && typeOnly) continue;
      out.push(`${DESCRIBE_EXTRA}:${line}: imports ${spec ?? "a computed module"}; only \`import type\` from @/lib/api-auth ${why}`);
    }
    const code = codeOnly(file.text);
    if (/\basync\b|\bawait\b/.test(code)) out.push(`${DESCRIBE_EXTRA}: uses async; rules are synchronous ${why}`);
    if (/\bfetch\s*\(/.test(code)) out.push(`${DESCRIBE_EXTRA}: calls fetch; rules read only the caller ${why}`);
    if (/\bprocess\b/.test(code)) out.push(`${DESCRIBE_EXTRA}: reads process (process.env in any form); rules read only the caller ${why}`);
    if (/\bglobalThis\b/.test(code)) out.push(`${DESCRIBE_EXTRA}: reads globalThis; rules read only the caller ${why}`);
    if (!/export\s+const\s+TOOL_EXTRA_RIGHTS\b/.test(code))
      out.push(`${DESCRIBE_EXTRA}: does not export TOOL_EXTRA_RIGHTS ${why}`);
  }
  for (const f of files) {
    if (f.rel === DESCRIBE_EXTRA || f.rel === DESCRIBE_ROUTE || !/^src\/.*\.(ts|tsx|js|mjs)$/.test(f.rel)) continue;
    if (/TOOL_EXTRA_RIGHTS|["']@\/lib\/describe-extra["']/.test(f.text))
      out.push(`${f.rel}: reads the describe extra rights; only ${DESCRIBE_ROUTE} may ${why}`);
  }
  return out;
}

/**
 * Check 35m (docs/FRAME.md 7c): the mail door has one extension point,
 * src/lib/platform/mail.ts (send with attachments and userId, status lookup).
 * No other file under src calls /api/mail/, so no Lab grows its own wrapper.
 */
const MAIL_MODULE = "src/lib/platform/mail.ts";

/**
 * A door path split into string pieces (`"/api/" + "mail/status/"`). Checks
 * 35m, 35o and 35p are text rules: they catch the literal path and this common
 * split, where a piece that is only `/api` or `/api/` is joined with a piece
 * that starts with the door's segment. A path built another way (from a
 * variable or a template expression) is left to the review.
 */
function splitDoorPath(code, segment) {
  return new RegExp(String.raw`["'\x60]\/?api\/?["'\x60]\s*\+\s*["'\x60]\/?${segment}\b`).test(code);
}

export function mailDoorFindings(files) {
  const why = "(docs/FRAME.md 7c, check 35m)";
  const out = [];
  for (const f of files) {
    if (f.rel === MAIL_MODULE || !/^src\/.*\.(ts|tsx|js|mjs)$/.test(f.rel)) continue;
    const code = codeOnly(f.text);
    if (/\/api\/mail\//.test(code) || splitDoorPath(code, "mail"))
      out.push(`${f.rel}: calls the platform mail door itself; use sendMail / getMailStatus from ${MAIL_MODULE} ${why}`);
  }
  return out;
}

/**
 * Check 35n (docs/FRAME.md 7c): retention has one place,
 * src/server/retention/registry.ts, with three categories: an age period
 * (RETENTION_REGISTRY), the row's own date (RETENTION_BY_ROW_DATE) and a
 * lifecycle (LIFECYCLE_BOUND, endsWith "member" or "organisation"). No other
 * file under src declares a retention list of its own.
 */
const RETENTION_REGISTRY_FILE = "src/server/retention/registry.ts";
const RETENTION_LISTS = /\bexport\s+const\s+(RETENTION_REGISTRY|RETENTION_BY_ROW_DATE|LIFECYCLE_BOUND)\b/;

export function retentionFindings(files) {
  const why = "(docs/FRAME.md 7c, check 35n)";
  const out = [];
  for (const f of files) {
    if (!/^src\/.*\.(ts|tsx|js|mjs)$/.test(f.rel)) continue;
    const code = codeOnly(f.text);
    if (f.rel !== RETENTION_REGISTRY_FILE) {
      const m = RETENTION_LISTS.exec(code);
      if (m) out.push(`${f.rel}: declares ${m[1]}; retention lists live only in ${RETENTION_REGISTRY_FILE} ${why}`);
      continue;
    }
    for (const m of code.matchAll(/\bendsWith\s*:\s*["'`]([^"'`]*)["'`]/g))
      if (m[1] !== "member" && m[1] !== "organisation")
        out.push(`${f.rel}: lifecycle "${m[1]}"; endsWith is "member" or "organisation" ${why}`);
  }
  return out;
}

/**
 * Check 35o (docs/FRAME.md 7c): the organisation member list has one place,
 * getOrganisationMembers in src/lib/platform-access.ts (on the shared Suite
 * client). No other file under src calls the Suite member route itself.
 */
const MEMBER_LIST_FILES = new Set(["src/lib/platform-access.ts", "src/lib/platform-client/core/suite.ts"]);

export function memberListFindings(files) {
  const why = "(docs/FRAME.md 7c, check 35o)";
  const out = [];
  for (const f of files) {
    if (MEMBER_LIST_FILES.has(f.rel) || !/^src\/.*\.(ts|tsx|js|mjs)$/.test(f.rel)) continue;
    const code = codeOnly(f.text);
    if (/\/api\/organisations\/current\/members/.test(code) || splitDoorPath(code, String.raw`organisations\/current\/members`))
      out.push(`${f.rel}: calls the Suite member list itself; use getOrganisationMembers from src/lib/platform-access.ts ${why}`);
  }
  return out;
}

/** Check 35p: the model catalogue is read only by src/lib/platform/models.ts. */
export function modelCatalogueFindings(files) {
  const why = "(docs/FRAME.md 7c, check 35p)";
  const out = [];
  for (const f of files) {
    if (f.rel === "src/lib/platform/models.ts" || !/^src\/.*\.(ts|tsx|js|mjs)$/.test(f.rel)) continue;
    const code = codeOnly(f.text);
    if (/\/api\/llm\/models\b/.test(code) || splitDoorPath(code, String.raw`llm\/models`))
      out.push(`${f.rel}: reads the model catalogue itself; use listModels from src/lib/platform/models.ts ${why}`);
  }
  return out;
}

/**
 * Check 35q (docs/FRAME.md 7c): the media door (image, speech, music, video
 * jobs and their download) is named only by src/lib/platform/media.ts. Block
 * 27 already keeps the literal path out of files outside src/lib/platform;
 * this rule also covers the split form and a second file inside
 * src/lib/platform, so no Lab grows its own media client.
 */
const MEDIA_MODULE = "src/lib/platform/media.ts";

export function mediaDoorFindings(files) {
  const why = "(docs/FRAME.md 7c, check 35q)";
  const out = [];
  for (const f of files) {
    if (f.rel === MEDIA_MODULE || !/^src\/.*\.(ts|tsx|js|mjs)$/.test(f.rel)) continue;
    const code = codeOnly(f.text);
    if (/\/api\/media\b/.test(code) || splitDoorPath(code, "media"))
      out.push(
        `${f.rel}: calls the platform media door itself; use generateImage, transcribe, generateSpeech, generateMusic, startVideo, getMediaJob, findVideoJob or downloadMediaJob from ${MEDIA_MODULE} ${why}`,
      );
  }
  return out;
}

/**
 * Check 35r (docs/FRAME.md 7c): the hand-over answer for the same person on
 * both sides carries the service's own zero shape, UNCHANGED_REASSIGNED in
 * src/server/services/platform-reassign.ts: an object literal whose every
 * value is the literal 0, so nothing but names can leave through it.
 */
const REASSIGN_SERVICE = "src/server/services/platform-reassign.ts";

export function unchangedReassignFindings(files) {
  const file = files.find((f) => f.rel === REASSIGN_SERVICE);
  if (!file) return [];
  const why = "(docs/FRAME.md 7c, check 35r)";
  const m = /export\s+const\s+UNCHANGED_REASSIGNED\b[^=]*=\s*\{([^}]*)\}\s*(?:as\s+const\s*)?;/.exec(codeOnly(file.text));
  if (!m) return [`${REASSIGN_SERVICE}: does not export UNCHANGED_REASSIGNED as an object literal of zeros ${why}`];
  const out = [];
  for (const raw of m[1].split(",")) {
    const entry = raw.trim();
    if (!entry) continue;
    if (!/^["']?[A-Za-z_$][\w$]*["']?\s*:\s*0$/.test(entry))
      out.push(`${REASSIGN_SERVICE}: UNCHANGED_REASSIGNED entry "${entry}" is not "name: 0" ${why}`);
  }
  return out;
}

/**
 * Check 35s: src/lib/customer-colour-names.ts (Lab-owned) exports
 * LEGACY_COLOUR_NAMES as literal `"name": "#hex"` entries, no imports; only
 * src/lib/customer-colour.ts reads it, so a stored name is shown only through
 * customerColourStyle() / <CustomerColour>.
 */
const COLOUR_NAMES = "src/lib/customer-colour-names.ts";
const COLOUR_NAME_READERS = new Set([COLOUR_NAMES, "src/lib/customer-colour.ts"]);

export function legacyColourNameFindings(files) {
  const why = "(docs/FRAME.md 10.1, check 35s)";
  const out = [];
  for (const f of files) {
    if (COLOUR_NAME_READERS.has(f.rel) || !/^src\//.test(f.rel)) continue;
    if (importsOf(f.text).some((i) => i.spec && /(?:^|\/)customer-colour-names(?:\.ts)?$/.test(i.spec)))
      out.push(`${f.rel}: reads ${COLOUR_NAMES}; a stored colour name goes only through customerColourStyle() / <CustomerColour> ${why}`);
  }
  const file = files.find((f) => f.rel === COLOUR_NAMES);
  if (!file) return out;
  if (importsOf(file.text).length > 0) out.push(`${COLOUR_NAMES}: has an import; the table is plain data ${why}`);
  const m = /export\s+const\s+LEGACY_COLOUR_NAMES\b[^=]*=\s*\{([^}]*)\}\s*(?:as\s+const\s*)?;/.exec(codeOnly(file.text));
  if (!m) return [...out, `${COLOUR_NAMES}: does not export LEGACY_COLOUR_NAMES as an object literal ${why}`];
  for (const raw of m[1].split(",")) {
    const entry = raw.trim();
    if (!entry) continue;
    if (!/^(?:[a-z][a-z0-9]*|(["'])[a-z][a-z0-9 -]{0,63}\1)\s*:\s*(["'])#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})\2$/.test(entry))
      out.push(`${COLOUR_NAMES}: entry "${entry}" is not "lower-case name": "#hex" ${why}`);
  }
  return out;
}

/** Block 35: every Lab extension rule. */
export function labExtensionFindings({ files, pkg, envExample = "" }) {
  return [
    ...bearerVerifierFindings(files),
    ...labPlatformRouteFindings(files, envExample),
    ...credentialReaderFindings(files),
    ...sessionStateFindings(files),
    ...labErrorCodeFindings(files),
    ...unchangedReassignFindings(files),
    ...legacyColourNameFindings(files),
    ...describeExtraFindings(files),
    ...mailDoorFindings(files),
    ...retentionFindings(files),
    ...memberListFindings(files),
    ...modelCatalogueFindings(files),
    ...mediaDoorFindings(files),
    ...exportFilesFindings(files),
    ...healthExtraFindings(files),
    ...publicPathFindings(files),
    ...toolAliasFindings(files),
    ...customerDomainFindings(files),
    ...(pkg ? devPortFindings(files, pkg) : []),
  ];
}
