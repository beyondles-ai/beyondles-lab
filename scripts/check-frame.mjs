#!/usr/bin/env node
/**
 * Frame self-check: the repo half of the `/lab-pipeline check` list, run
 * in CI on every PR and locally with `npm run check:frame`.
 *
 * It checks what a Lab built from this template must keep, so that a Lab
 * passes the pipeline checklist without manual fixes. Server-side items
 * (ports, tunnel, DNS, Access, .env on the host) are outside the repo and
 * stay with `/lab-pipeline check`. The rule of every block is listed in
 * docs/FRAME.md, section 10.
 *
 * Every block runs and prints one line: `[<id>] ok`, `[<id>] FAIL (<n>)` or
 * `[<id>] skipped: <reason>`. Skipped is never passed: the pass line names
 * every skipped block. All findings are printed at the end, each with the
 * block, the file (and line) and what to do. Exit 0 = passed, 1 = at least
 * one finding, 2 = wrong usage. Every block is a hard failure: one
 * strictness for every Lab, no waivers.
 *
 *   node scripts/check-frame.mjs                                  this repo, profile lab
 *   node scripts/check-frame.mjs --root <lab>                     another Lab's folder
 *   node scripts/check-frame.mjs --root <lab> --json              the result as JSON
 *   node scripts/check-frame.mjs --release                        plus the release-only rules
 *   node scripts/check-frame.mjs --base develop                   block 24 against the base branch
 *   node scripts/check-frame.mjs --profile core --root <product>  a core product
 *
 * With `--root` the check reads that folder and its git index (tracked files
 * only; a folder that is not a git checkout is scanned as a whole tree), and
 * compares it with THIS check's own data (scripts/support/doors-pins.json,
 * scripts/support/frame-manifest.json). Running a fresh template checkout
 * against a Lab therefore measures the Lab against the newest frame.
 *
 * Profile "core" checks a core product (The Brain, Beyondles HorAIzon,
 * Beyondles Suite); its rules are in scripts/support/core-profile.mjs.
 */
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseFrameArgs, runCoreProfile } from "./support/core-profile.mjs";
import {
  doorsPinFindings,
  sharedVersionFindings,
} from "./support/doors-pin.mjs";
import {
  DARK_MODE,
  SWALLOW,
  catchReason,
  commentsIn,
} from "./support/frame-rules.mjs";
import {
  DOOR_SURFACES,
  doorFieldFindings,
  messageFindings,
  usageInLabFindings,
} from "./support/customer-surfaces.mjs";
import { alertCallFindings } from "./support/alert-calls.mjs";
import { informalAddressFindings } from "./support/informal-address.mjs";
import { jobReportingFindings } from "./support/job-reporting.mjs";
import { keyAreaFindings } from "./support/key-areas.mjs";
import {
  memoryDoorFindings,
  neverWroteNotes,
} from "./support/memory-door.mjs";
import { notificationFindings } from "./support/notifications.mjs";
import { personalKeyFindings } from "./support/personal-keys.mjs";
import { labExtensionFindings } from "./support/lab-extensions.mjs";
import {
  tsxLoadTestFindings,
  tsxSourceKind,
  tsxTsconfigFindings,
} from "./support/tsx-entries.mjs";
import { loadMessages } from "./support/messages.mjs";
import {
  codeFilesIn,
  codeOnly,
  createContext,
  formatReport,
  grepCode,
  isFrameCheck,
  isMainModule,
  isReleasePullRequest,
  jsonReport,
  kindOf,
  runBlocks,
  SHARED_MODULE_DESTS,
  skip,
} from "./support/driver.mjs";
import { mandatoryFileFindings } from "./support/mandatory-files.mjs";
import { ciFindings } from "./support/ci-rules.mjs";
import { ownLoginFindings, providerFindings } from "./support/providers.mjs";
import {
  requestAddressFindings,
  suiteAddressFindings,
} from "./support/addresses.mjs";
import {
  doorCallFindings,
  modelIdFindings,
  tokenFloorFindings,
} from "./support/door-use.mjs";
import { accessCodeFindings } from "./support/access-code.mjs";
import {
  MIGRATION_BASELINE,
  baseMigrationFolders,
  migrationBaseBranch,
  migrationFindings,
} from "./support/migrations.mjs";
import { deployConfFindings } from "./support/deploy-conf.mjs";
import { deployFindings } from "./support/deploy-rules.mjs";
import { staffMailFindings } from "./support/staff-mail.mjs";
import {
  buildDownloadFindings,
  composeFindings,
  imagePinFindings,
  repoHygieneFindings,
  runtimePinFindings,
} from "./support/hygiene.mjs";
import {
  datedDocsFindings,
  exclusionReasonFindings,
  releaseHandoverFindings,
  staleHostFindings,
} from "./support/docs-rules.mjs";
import {
  frameIntegrityFindings,
  loadFrameManifest,
  normaliseText,
  sha256,
} from "./support/frame-manifest.mjs";
import {
  closedImports,
  colourOutOfScope,
  externalLinkHits,
  inlineColourHits,
  isClosedPagesSurface,
  isMaskLine,
  maskCustomerColourHex,
  maskLineIndexes,
  nativeDialogHits,
  inlineStyleColourHits,
  publicPathsOf,
} from "./support/design-rules.mjs";

// --- blocks -----------------------------------------------------------------

/**
 * The repo root holds tool settings only. Common tool config shapes pass
 * (`playwright.config.ts`, `vitest.integration.config.ts`, `tsconfig.*.json`,
 * `components.json`); names a shell mishap leaves (quotes, brackets, spaces)
 * fail block 21 as well.
 */
const ROOT_CONFIG =
  /^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*\.config\.(?:ts|mts|cts|js|mjs|cjs|json)|tsconfig(?:\.[a-z0-9-]+)*\.json|components\.json|\.nvmrc|\.npmrc|\.editorconfig|\.node-version)$/;
const ROOT_ALLOWED = new Set([
  ".beyondles-shared.json",
  ".dockerignore",
  ".env.example",
  ".gitattributes",
  ".gitignore",
  ".prettierignore",
  ".prettierrc.json",
  "README.md",
  "eslint.config.mjs",
  "next.config.ts",
  "next-env.d.ts",
  "package-lock.json",
  "package.json",
  "postcss.config.mjs",
  "prisma.config.ts",
  "tsconfig.json",
  "tsconfig.tsbuildinfo",
  "vitest.config.ts",
  "CLAUDE.md",
  "AGENTS.md",
  "LICENSE",
  // In a `git worktree` checkout `.git` is a file pointing at the main clone.
  ".git",
]);

function forbiddenFiles(ctx) {
  const out = [];
  if (ctx.exists("ecosystem.config.js"))
    out.push(
      "forbidden file in repo: ecosystem.config.js (Labs run in Docker Compose, not pm2)",
    );
  for (const rel of ctx.files) {
    const base = rel.split("/").pop();
    if (/^\.env($|\.)/.test(base) && base !== ".env.example")
      out.push(
        `forbidden file in repo: ${rel} (an environment file is never committed; .env.example has names only)`,
      );
  }
  for (const rel of ctx.symlinks ?? [])
    out.push(
      `tracked symlink: ${rel}; the frame check never follows it (it could point outside the Lab). Commit the file itself, or remove the link`,
    );
  for (const rel of ctx.files.filter((f) => !f.includes("/"))) {
    if (ROOT_ALLOWED.has(rel) || ROOT_CONFIG.test(rel)) continue;
    out.push(
      /\.md$/i.test(rel)
        ? `unexpected document at the repo root: ${rel}; documents live in docs/ (move it there and date it)`
        : `unexpected file at the repo root: ${JSON.stringify(rel)}; the root holds tool settings only. Move it into a folder, or remove it`,
    );
  }
  return out;
}

const ENV_EXAMPLE_LINES = [
  "NEXT_PUBLIC_PLATFORM_URL",
  "NEXT_PUBLIC_APP_URL",
  "PLATFORM_API_URL",
  "PLATFORM_API_KEY",
  "PLATFORM_EXPORT_KEY",
  "PLATFORM_DELETE_KEY",
  "PLATFORM_REASSIGN_KEY",
  "BRAIN_API_URL",
  "ON_BEHALF_ISSUER",
  "MCP_SELF_BASE_URL",
  "MCP_ENABLED",
  "CONTRACT_CHECK",
  "API_RATE_LIMIT_PER_MINUTE",
  "MCP_RATE_LIMIT_PER_MINUTE",
  "ON_BEHALF_RATE_LIMIT_PER_MINUTE",
];
const RATE_LIMITS = [
  "API_RATE_LIMIT_PER_MINUTE",
  "MCP_RATE_LIMIT_PER_MINUTE",
  "ON_BEHALF_RATE_LIMIT_PER_MINUTE",
];

function envExample(ctx) {
  const text = ctx.read(".env.example");
  const out = [];
  for (const name of ENV_EXAMPLE_LINES)
    if (!new RegExp(`^${name}=`, "m").test(text))
      out.push(
        `.env.example has no line ${name}= (a frame variable; never remove one)`,
      );
  if (/^JWT_SECRET=/m.test(text) || /^ALLOW_LOCAL_JWT=/m.test(text))
    out.push(
      ".env.example sets JWT_SECRET/ALLOW_LOCAL_JWT; a server .env must never carry them",
    );
  for (const name of RATE_LIMITS)
    if (new RegExp(`^${name}=\\s*["']?0["']?\\s*$`, "m").test(text))
      out.push(
        `.env.example sets ${name}=0, which switches the limit off; leave it empty (the default) or give a number`,
      );
  return out;
}

/** The lines of the `app` service of docker/docker-compose.yml. */
function composeAppService(ctx) {
  const lines = ctx
    .read("docker/docker-compose.yml")
    .replace(/\r\n/g, "\n")
    .split("\n");
  const start = lines.findIndex((l) => /^ {2}app:\s*$/.test(l));
  if (start === -1) return null;
  const end = lines.findIndex((l, i) => i > start && /^ {0,2}\S/.test(l));
  return lines
    .slice(start + 1, end === -1 ? undefined : end)
    .filter((l) => !/^\s*#/.test(l));
}

const reads = (code, name) =>
  new RegExp(
    `(process\\.env|\\benv)\\s*(\\.\\s*${name}\\b|\\[\\s*["']${name}["']\\s*\\])`,
  ).test(code);
const codeOf = (ctx, rel) => codeOnly(ctx.read(rel));

function platformKeys(ctx) {
  const out = [];
  const app = composeAppService(ctx);
  if (!app) out.push("docker/docker-compose.yml has no service app");
  else
    for (const name of [
      "PLATFORM_DELETE_KEY",
      "PLATFORM_REASSIGN_KEY",
      ...RATE_LIMITS,
    ])
      if (!app.some((l) => new RegExp(`^\\s+${name}:`).test(l)))
        out.push(
          `docker/docker-compose.yml: service app does not pass ${name} (the code reads it; without the line it is unset in the container)`,
        );
  const files = {
    export: "src/lib/platform-export-auth.ts",
    delete: "src/lib/platform-delete-auth.ts",
    reassign: "src/lib/platform-reassign-auth.ts",
  };
  const keys = {
    export: "PLATFORM_EXPORT_KEY",
    delete: "PLATFORM_DELETE_KEY",
    reassign: "PLATFORM_REASSIGN_KEY",
  };
  for (const [purpose, rel] of Object.entries(files)) {
    if (!ctx.exists(rel)) continue;
    const code = codeOf(ctx, rel);
    if (!reads(code, keys[purpose]))
      out.push(
        `${rel} does not read ${keys[purpose]}; each platform route has its own key`,
      );
    for (const [other, name] of Object.entries(keys))
      if (other !== purpose && reads(code, name))
        out.push(
          `${rel} reads ${name}; one key per purpose (export, delete, reassign), never a fallback to another`,
        );
  }
  const org = "src/app/api/platform/organisation/route.ts";
  if (
    ctx.exists(org) &&
    !/export\s+async\s+function\s+DELETE\b/.test(ctx.read(org))
  )
    out.push(`${org} exports no DELETE handler`);
  return out;
}

function onBehalfWrapper(ctx) {
  const rel = "src/lib/platform/on-behalf.ts";
  const WRAPPER = 'export * from "@/lib/doors/on-behalf";';
  if (!ctx.exists(rel)) return [];
  const code = ctx
    .read(rel)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  return code === WRAPPER
    ? []
    : [
        `${rel} must be only the re-export of the shared verifier (${WRAPPER}); found other code`,
      ];
}

function doorsPin(ctx) {
  const dir = "src/lib/doors";
  if (!ctx.exists(dir))
    return [`${dir} (the copy of doors) is missing: sync beyondles-shared`];
  const prefix = `${dir}/`;
  const list = () => ctx.files.filter((f) => f.startsWith(prefix));
  return doorsPinFindings(
    { read: ctx.read, exists: ctx.exists, list },
    dir,
    "ts",
  );
}

function sharedVersions(ctx) {
  // Only the known modules at their fixed destinations: a module the Lab
  // invents would turn its own folder into "generated" code nobody checks.
  const unknown = (ctx.sharedManifest?.modules ?? [])
    .filter(
      (m) =>
        !Object.hasOwn(SHARED_MODULE_DESTS, String(m?.name)) ||
        SHARED_MODULE_DESTS[m.name] !==
          String(m?.dest ?? "").replace(/\/+$/, ""),
    )
    .map(
      (m) =>
        `.beyondles-shared.json declares ${JSON.stringify({ name: m?.name, dest: m?.dest })}: only ${Object.entries(
          SHARED_MODULE_DESTS,
        )
          .map(([name, dest]) => `${name} -> ${dest}`)
          .join(", ")} are shared modules; take the template's file`,
    );
  return [
    ...unknown,
    ...sharedVersionFindings({
      manifest: ctx.sharedManifest,
      read: ctx.read,
      exists: ctx.exists,
      workflows: ctx
        .under(".github/workflows", /\.ya?ml$/)
        .map((rel) => ({ rel, text: ctx.read(rel) })),
    }),
  ];
}

function registration(ctx) {
  const out = [];
  if (
    ctx.exists("src/instrumentation.ts") &&
    !/registerInBackground\(\)/.test(codeOf(ctx, "src/instrumentation.ts"))
  )
    out.push(
      "src/instrumentation.ts does not call registerInBackground() (self-registration at the platform registry)",
    );
  if (
    ctx.exists("src/lib/platform/register.ts") &&
    !/\/api\/registry\/self/.test(ctx.read("src/lib/platform/register.ts"))
  )
    out.push(
      "src/lib/platform/register.ts does not post to /api/registry/self",
    );
  return out;
}

const messageKeys = (obj, prefix = "") =>
  Object.entries(obj ?? {}).flatMap(([k, v]) =>
    v && typeof v === "object"
      ? messageKeys(v, `${prefix}${k}.`)
      : [`${prefix}${k}`],
  );

/** The message trees of one context (one Lab), loaded once per context. */
const messagesCache = new WeakMap();
function messages(ctx) {
  if (!messagesCache.has(ctx)) {
    // A symlink under messages/ is never followed (block 2 fails on it).
    const linked = (ctx.symlinks ?? []).some((rel) =>
      rel.startsWith("messages/"),
    );
    const none = (locale) => ({
      tree: {},
      problems: [`messages/${locale}: a tracked symlink is not read`],
      layout: "missing",
    });
    messagesCache.set(ctx, {
      de: linked ? none("de") : loadMessages(ctx.root, "de"),
      en: linked ? none("en") : loadMessages(ctx.root, "en"),
    });
  }
  return messagesCache.get(ctx);
}

/** Dotted keys whose text is empty or only white space. */
const emptyTexts = (tree, prefix = "") =>
  Object.entries(tree ?? {}).flatMap(([k, v]) =>
    v && typeof v === "object"
      ? emptyTexts(v, `${prefix}${k}.`)
      : typeof v === "string" && v.trim() === ""
        ? [`${prefix}${k}`]
        : [],
  );

function sameKeys(ctx) {
  const { de, en } = messages(ctx);
  const out = [...de.problems, ...en.problems];
  const loaded = out.length === 0;
  for (const [label, tree] of [
    ["German", de.tree],
    ["English", en.tree],
  ]) {
    const empty = emptyTexts(tree);
    if (empty.length > 0)
      out.push(
        `the ${label} messages have an empty text: ${empty.slice(0, 5).join(", ")}${empty.length > 5 ? ` and ${empty.length - 5} more` : ""}; every key carries a text in both languages`,
      );
  }
  if (loaded) {
    const a = messageKeys(de.tree).sort();
    const b = messageKeys(en.tree).sort();
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      const onlyDe = a.filter((k) => !b.includes(k)).slice(0, 5);
      const onlyEn = b.filter((k) => !a.includes(k)).slice(0, 5);
      out.push(
        `the German and English messages do not have the same keys (only German: ${onlyDe.join(", ") || "-"}; only English: ${onlyEn.join(", ") || "-"})`,
      );
    }
  }
  return out;
}

function formalGerman(ctx) {
  return informalAddressFindings(messages(ctx).de.tree ?? {}).map(
    ({ key, hits }) =>
      `German messages "${key}" addresses the reader informally (${hits.join(", ")}); use the formal "Sie"`,
  );
}

function templateLeftovers(ctx, manifest) {
  if (ctx.isTemplate) skip("template repo");
  const out = [];
  const pattern = new RegExp(
    `${ctx.templateKey}|${["Example", "Lab"].join("")}`,
  );
  const leftovers = ctx.files
    .filter(
      (f) =>
        /\.(ts|tsx|json|yml|md|prisma|sh|mjs)$/.test(f) ||
        f.split("/").pop() === "Dockerfile",
    )
    .filter(
      (f) =>
        !f.endsWith("rename-lab.mjs") &&
        !isFrameCheck(f) &&
        !ctx.isGenerated(f),
    )
    .filter((f) => pattern.test(ctx.read(f)));
  if (leftovers.length > 0)
    out.push(
      `template name still present in: ${leftovers.slice(0, 10).join(", ")}; run \`npm run rename\``,
    );
  if (ctx.pkg.name === ctx.templateKey)
    out.push(
      `package.json still carries the template name "${ctx.templateKey}"; run \`npm run rename\``,
    );
  const names = { labKey: ctx.labKey, labName: ctx.labName };
  for (const [rel, digest] of Object.entries(manifest?.example ?? {}))
    if (
      ctx.exists(rel) &&
      sha256(normaliseText(ctx.read(rel), names)) === digest
    )
      out.push(
        `template example still unchanged: ${rel}; replace Note with your own objects or delete it`,
      );
  // The template's generic icon is a template leftover too.
  const assets = manifest?.templateAssets ?? {
    "src/app/icon.png": TEMPLATE_ICON_MD5,
  };
  for (const [rel, md5] of Object.entries(assets)) {
    const buf = ctx.readBuffer(rel);
    if (buf && createHash("md5").update(buf).digest("hex") === md5)
      out.push(
        `${rel} is still the generic template icon: put the Lab's Suite toolbox glyph into design/app-icon.svg and run node scripts/render-icons.mjs`,
      );
  }
  if (ctx.read("design/app-icon.svg").includes("TEMPLATE:"))
    out.push("design/app-icon.svg still has the template placeholder glyph");
  return out;
}

function swallowed(ctx) {
  const files = codeFilesIn(ctx, [
    "src",
    "scripts",
    "ops",
    "mcp",
    "docker",
  ]).filter(
    (f) =>
      /\.(ts|tsx|mjs|js|sh)$/.test(f) || f.split("/").pop() === "Dockerfile",
  );
  const out = [];
  for (const rel of files) {
    const kind = kindOf(rel);
    const raw = ctx.read(rel).replace(/\r\n/g, "\n");
    // Comments are blanked in place, so an offset in `code` is the same in `raw`.
    const code = codeOnly(raw, kind);
    for (const [pattern, what] of SWALLOW) {
      const global = new RegExp(
        pattern.source,
        pattern.flags.includes("g") ? pattern.flags : pattern.flags + "g",
      );
      for (const m of code.matchAll(global)) {
        if (kind === "sh" && !/\|\|/.test(m[0])) continue; // catch patterns are JavaScript
        const n = code.slice(0, m.index).split("\n").length;
        if (kind === "js") {
          // Owner decision D2: a catch whose body states the reason passes.
          const body = raw.slice(m.index, m.index + m[0].length);
          if (catchReason(body)) continue;
          const placeholder = commentsIn(body).join(" ");
          if (placeholder) {
            out.push(
              `${rel}:${n}: ${what} with a comment that gives no reason (${JSON.stringify(placeholder.slice(0, 60))}); write the reason as a sentence, handle the failure, log it, or let it propagate`,
            );
            continue;
          }
        }
        out.push(
          `${rel}:${n}: ${what}; handle the failure, log it, let it propagate, or write the reason as a sentence in the catch`,
        );
      }
    }
  }
  return out;
}

function platformLlmSettings(ctx) {
  const files = ["src", "docker", "ops", "scripts", "mcp", ".github"]
    .flatMap((d) => ctx.under(d))
    .concat(ctx.files.includes(".env.example") ? [".env.example"] : [])
    .filter(
      (f) =>
        !isFrameCheck(f) &&
        !f.startsWith("src/lib/platform/") &&
        !/\.(png|ico|woff2?|jpe?g)$/i.test(f),
    );
  return grepCode(ctx, files, (l) => /\bPLATFORM_LLM_[A-Z0-9_]+/.test(l)).map(
    ({ rel, n, line }) =>
      `${rel}:${n}: names a PLATFORM_LLM_* setting outside the door client (${line}); model choice and keys live on the platform`,
  );
}

const HEX_RULE =
  /(?<![\w&/])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\w-])/;

function design(ctx) {
  const out = [];
  const manifest = ctx.sharedManifest ?? {};
  if (
    !(manifest.modules ?? []).some(
      (m) => m.name === "app-shell" && m.dest === "src/components/app-shell",
    )
  )
    out.push(
      '.beyondles-shared.json has no module { "name": "app-shell", "dest": "src/components/app-shell" }',
    );
  const code = (rel) => codeOnly(ctx.read(rel));
  const layout = "src/app/(app)/layout.tsx";
  if (ctx.exists(layout)) {
    const text = code(layout);
    if (
      !/import\s*\{[^}]*\bAppShell\b[^}]*\}\s*from\s*["']@\/components\/app-shell["']/.test(
        text,
      ) ||
      !/<AppShell\b/.test(text)
    )
      out.push(
        `${layout} does not render AppShell from @/components/app-shell (the shared frame)`,
      );
    if (!/["']@\/components\/app-shell\/app-shell\.css["']/.test(text))
      out.push(
        `${layout} does not import @/components/app-shell/app-shell.css`,
      );
  }
  const rootNotFound = "src/app/not-found.tsx";
  if (ctx.exists(rootNotFound)) {
    const text = code(rootNotFound);
    if (
      !/<PageState\b/.test(text) ||
      !/["']@\/components\/app-shell\/app-shell\.css["']/.test(text)
    )
      out.push(
        `${rootNotFound} does not render PageState with @/components/app-shell/app-shell.css (the styled not-found state)`,
      );
    if (!/getTranslations\(\s*["']states["']\s*\)/.test(text))
      out.push(
        `${rootNotFound} does not take its texts from the "states" messages (English and German)`,
      );
  }
  if (
    ctx.exists("src/app/kein-zugriff/page.tsx") &&
    !/<NoAccess\b/.test(code("src/app/kein-zugriff/page.tsx"))
  )
    out.push(
      "src/app/kein-zugriff/page.tsx does not render NoAccess from @/components/app-shell",
    );
  if (
    ctx.exists("src/app/kein-zugriff/layout.tsx") &&
    !/["']@\/components\/app-shell\/app-shell\.css["']/.test(
      code("src/app/kein-zugriff/layout.tsx"),
    )
  )
    out.push(
      "src/app/kein-zugriff/layout.tsx does not import @/components/app-shell/app-shell.css",
    );

  // A loading.tsx for a whole group (or the root) wraps every page in one
  // Suspense boundary, so a notFound() thrown by a page streams after the
  // status line was sent: the "not found" page then answers HTTP 200.
  for (const rel of ["src/app/(app)/loading.tsx", "src/app/loading.tsx"])
    if (ctx.exists(rel))
      out.push(
        `${rel}: a group-wide loading.tsx turns notFound() into HTTP 200; show loading states per page instead`,
      );
  // The same holds for any loading.tsx in or above a page that calls
  // notFound(): its Suspense boundary streams first, the 404 becomes a 200.
  // Decide not-found first, then wrap only the slow part in <Suspense>.
  const appFiles = ctx.under("src/app", /\.(tsx|ts|jsx|js)$/);
  const notFoundPages = appFiles.filter(
    (f) => /\/page\.[jt]sx?$/.test(f) && /\bnotFound\s*\(/.test(code(f)),
  );
  for (const loading of appFiles.filter((f) => /\/loading\.[jt]sx?$/.test(f))) {
    const dir = loading.slice(0, loading.lastIndexOf("/") + 1);
    const page = notFoundPages.find((f) => f.startsWith(dir));
    if (page)
      out.push(
        `${loading}: sits in or above ${page}, which calls notFound(); the loading boundary turns its 404 into HTTP 200. Remove it and wrap only the slow part of the page in <Suspense fallback={<PageState variant="loading" />}> after the not-found decision`,
      );
  }

  const deps = { ...ctx.pkg.dependencies, ...ctx.pkg.devDependencies };
  if (deps["next-themes"])
    out.push(
      "package.json depends on next-themes: light only, no theme switch",
    );

  const PALETTE =
    "slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose";
  const TOKENS = "use the Beyondles names from src/app/globals.css";
  // Owner decision D1: the colour rules apply to the pages behind the login
  // and their components only; public pages, mail, report, embed and widget
  // code cannot read the Lab's stylesheet.
  const exempt = colourOutOfScope(publicPathsOf(publicPathsSource(ctx.read)));
  const srcFiles = ctx.under("src").filter((f) => !ctx.isGenerated(f));
  // A file that a closed page or a closed component imports keeps the
  // colour rules, whatever its folder or name.
  const usedByClosed = closedImports(
    srcFiles,
    (rel) => codeOf(ctx, rel),
    ctx.exists,
    exempt,
  );
  const outOfScope = (rel) => exempt(rel) && !usedByClosed.has(rel);
  const usedNote = (rel) =>
    usedByClosed.has(rel)
      ? ` (${rel} is used by the closed page ${usedByClosed.get(rel)}; it keeps the colour rules)`
      : "";
  const colourFile = (rel) => !outOfScope(rel);
  const onClosedPages = (rel) =>
    (isClosedPagesSurface(rel) || usedByClosed.has(rel)) && !outOfScope(rel);
  // [pattern, what, files it applies to, a CSS mask line passes]
  const PALETTE_RULES = [
    // Not a custom property of the Lab's own (`var(--share-amber-50)`).
    [
      new RegExp(`(?<![\\w-])[a-z][a-z-]*-(${PALETTE})-\\d{2,3}\\b`),
      `Tailwind default palette class: ${TOKENS}`,
      colourFile,
    ],
    [
      new RegExp(`--color-(${PALETTE})-\\d{2,3}\\b`),
      `Tailwind default palette value: ${TOKENS}`,
      colourFile,
    ],
  ];
  const DESIGN = [
    ...DARK_MODE,
    ...PALETTE_RULES,
    [
      /\b[a-z-]+-\[(#|rgb|hsl|oklch)/,
      `arbitrary colour class: ${TOKENS}`,
      colourFile,
    ],
    [
      HEX_RULE,
      `raw hex colour: ${TOKENS}`,
      onClosedPages,
      true,
    ],
    // UI only (tsx/jsx): a server-side helper such as src/lib/suite-url.ts may
    // build a Suite address without being a link in the page.
    [
      /\bback\s*to\s*(the\s+)?(beyondles\s+)?suite\b|\bbackToSuite\b|\/toolbox\b/i,
      "own way back to the Suite: the frame's topbar has it",
      (rel) => /\.[jt]sx$/.test(rel),
    ],
    [
      /\b(Language|Locale|Lang)(Switch|Switcher|Select|Selector|Toggle|Picker|Menu)\b/,
      "language switch: the language comes from the Suite (NEXT_LOCALE)",
    ],
    [
      /\.set\(\s*(LOCALE_COOKIE|["']NEXT_LOCALE["'])/,
      "writes the language cookie: only the Suite does",
    ],
  ];
  const blank = (chunk) => chunk.replace(/[^\n]/g, " ");
  // The share blocks (share-ui) are generated, but since beyondles-shared
  // 1.18.0 they use only host colour names: a default palette class in them
  // fails like one in the Lab's own code.
  const shareDest = (ctx.sharedManifest?.modules ?? []).find(
    (m) => m?.name === "share-ui",
  )?.dest;
  const isShareUi = (rel) =>
    typeof shareDest === "string" &&
    rel.startsWith(`${shareDest.replace(/\/$/, "")}/`);
  for (const rel of ctx.under("src", /\.(ts|tsx|css)$/).filter(isShareUi)) {
    ctx
      .read(rel)
      .replace(/\r\n/g, "\n")
      .replace(/\/\*[\s\S]*?\*\//g, blank)
      .split("\n")
      .forEach((line, i) => {
        if (/^\s*(\/\/|\*)/.test(line)) return;
        for (const [pattern, what] of PALETTE_RULES)
          if (pattern.test(line)) out.push(`${rel}:${i + 1}: ${what}`);
      });
  }
  const designFiles = ctx
    .under("src", /\.(ts|tsx|css|mjs|js)$/)
    .filter((f) => !ctx.isGenerated(f) && !f.startsWith("src/generated/"));
  for (const rel of designFiles) {
    // Block comments are blanked (line numbers stay); a comment may name a rule.
    let text = ctx
      .read(rel)
      .replace(/\r\n/g, "\n")
      .replace(/\/\*[\s\S]*?\*\//g, blank);
    // The theme mapping in globals.css is the one place that names colour
    // values; it is blanked, the rest of that file is checked like any other.
    // The same holds for the custom properties declared in `:root { ... }`.
    if (rel === "src/app/globals.css")
      text = text.replace(/(?:@theme[^{]*|:root)\s*\{[^}]*\}/g, blank);
    const lines = text
      .split("\n")
      .map((line) => (/^\s*(\/\/|\*|\/\*)/.test(line) ? "" : line));
    // A customer's own brand colour in a colour input is data, not a UI
    // colour: only the hex rule reads these lines (docs/FRAME.md 10.1).
    const hexLines = /\.[jt]sx$/.test(rel)
      ? maskCustomerColourHex(lines.join("\n")).split("\n")
      : lines;
    // A mask declaration in a stylesheet may span lines (a gradient).
    const masks = rel.endsWith(".css")
      ? maskLineIndexes(lines.join("\n"))
      : new Set();
    const isMask = (line, i) => isMaskLine(line) || masks.has(i);
    lines.forEach((line, i) => {
      for (const [pattern, what, onlyFiles, maskPasses] of DESIGN) {
        if (onlyFiles && !onlyFiles(rel)) continue;
        if (maskPasses && isMask(line, i)) continue;
        if (pattern.test(pattern === HEX_RULE ? hexLines[i] : line))
          out.push(`${rel}:${i + 1}: ${what}${usedNote(rel)}`);
      }
    });
    if (onClosedPages(rel)) {
      const codeText = lines
        .map((line, i) => (isMask(line, i) ? "" : line))
        .join("\n");
      for (const { n, what } of inlineColourHits(codeText))
        out.push(`${rel}:${n}: ${what}${usedNote(rel)}`);
      if (/\.[jt]sx$/.test(rel))
        for (const { n, what } of inlineStyleColourHits(codeOnly(ctx.read(rel))))
          out.push(`${rel}:${n}: ${what}${usedNote(rel)}`);
    }
    if (/\.tsx$/.test(rel)) {
      const jsx = codeOnly(ctx.read(rel));
      for (const { n, what } of [
        ...nativeDialogHits(jsx),
        ...externalLinkHits(jsx),
      ])
        out.push(`${rel}:${n}: ${what}`);
    }
  }
  // The same rule for the texts: no own "Back to Suite" entry in the messages.
  const { de, en } = messages(ctx);
  for (const [label, tree] of [
    ["English messages", en.tree],
    ["German messages", de.tree],
  ]) {
    const hit = messageKeys(tree).find((k) => {
      const value = k.split(".").reduce((cur, part) => cur?.[part], tree);
      return (
        typeof value === "string" &&
        /\bback to (the )?(beyondles )?suite\b|zurück zur (beyondles )?suite/i.test(
          value,
        )
      );
    });
    if (hit)
      out.push(
        `${label}: "${hit}" is an own "Back to Suite" text; the frame's topbar has the way back`,
      );
  }
  return out;
}

function customerSurfaces(ctx) {
  const doorFiles = DOOR_SURFACES.flatMap((d) =>
    ctx.under(d, /\.(ts|tsx|mjs|js)$/),
  ).map((rel) => ({ rel, text: ctx.read(rel) }));
  const { de, en } = messages(ctx);
  const code = ctx
    .under("src", /\.(ts|tsx|mjs|js)$/)
    .filter((f) => !ctx.isGenerated(f))
    .map((rel) => ({ rel, text: ctx.read(rel) }));
  return [
    ...doorFieldFindings(doorFiles),
    ...messageFindings("English messages", en.tree ?? {}),
    ...messageFindings("German messages", de.tree ?? {}),
    ...usageInLabFindings(code),
  ];
}

function jobReporting(ctx) {
  const files = ["src", "scripts"]
    .flatMap((d) => ctx.under(d, /\.(ts|tsx|mjs)$/))
    .map((rel) => ({ rel, text: ctx.read(rel) }));
  return jobReportingFindings({ read: ctx.read, exists: ctx.exists, files });
}

function alertCalls(ctx) {
  const files = ["ops", "scripts", "docker"]
    .flatMap((d) => ctx.under(d, /\.sh$/))
    .map((rel) => ({ rel, text: ctx.read(rel) }));
  return alertCallFindings(files);
}

/**
 * Block 32: key areas and the function catalogue (docs/FRAME.md 5.3a). The
 * text half of the rule; the runtime half is the parity test. A missing file
 * fails, never skips. Rule in scripts/support/key-areas.mjs.
 */
function keyAreas(ctx) {
  return keyAreaFindings({ read: ctx.read, exists: ctx.exists });
}

/**
 * Block 33: notifications for members go through the platform's one
 * notification door with the shared notify() (docs/FRAME.md 9.7). Rule in
 * scripts/support/notifications.mjs.
 */
function notifications(ctx) {
  const files = codeFilesIn(
    ctx,
    ["src", "scripts", "ops", "docker"],
    /\.(ts|tsx|mjs|js|sh)$/,
  ).map((rel) => ({ rel, text: ctx.read(rel) }));
  return notificationFindings({
    exists: ctx.exists,
    read: ctx.read,
    files,
    schema: ctx.read("prisma/schema.prisma"),
    deps: { ...ctx.pkg.dependencies, ...ctx.pkg.devDependencies },
    modules: ctx.sharedManifest?.modules ?? [],
    isTemplateRepo: ctx.isTemplate,
  });
}

/**
 * Block 34: no personal key in the Lab (docs/FRAME.md 5.4, card #495). Keys
 * for a person's programs are created in the Beyondles Suite; a Lab creates
 * WORKER keys only. Rule in scripts/support/personal-keys.mjs.
 */
/**
 * Block 36: every tsx entry names scripts/tsconfig.json (36a) and every
 * long-running tsx entry is load-tested (36b), docs/FRAME.md 7. Rule in
 * scripts/support/tsx-entries.mjs.
 */
function tsxEntries(ctx) {
  const files = ctx.files
    .filter((rel) => tsxSourceKind(rel))
    .map((rel) => ({ rel, text: ctx.read(rel) }));
  const tests = ctx
    .under("tests", /\.test\.ts$/)
    .map((rel) => ({ rel, text: ctx.read(rel) }));
  return [
    ...tsxTsconfigFindings(files),
    ...tsxLoadTestFindings({
      files,
      tests,
      pkgText: ctx.exists("package.json") ? ctx.read("package.json") : "{}",
      exists: ctx.exists,
    }),
  ];
}

function personalKeys(ctx) {
  const files = codeFilesIn(ctx, ["src", "scripts"], /\.(ts|tsx|mjs|js)$/).map(
    (rel) => ({ rel, text: ctx.read(rel) }),
  );
  return personalKeyFindings({
    files,
    schema: ctx.exists("prisma/schema.prisma")
      ? ctx.read("prisma/schema.prisma")
      : "",
  });
}

/**
 * Block 35: the Lab extension points stay narrow (docs/FRAME.md 7c). Rules in
 * scripts/support/lab-extensions.mjs.
 */
function labExtensions(ctx) {
  const files = codeFilesIn(ctx, ["src"], /\.(ts|tsx|mjs|js)$/).map((rel) => ({
    rel,
    text: ctx.read(rel),
  }));
  return labExtensionFindings({
    files,
    pkg: ctx.pkg,
    envExample: ctx.exists(".env.example") ? ctx.read(".env.example") : "",
  });
}

/** The md5 of the template's generic icon (fallback when the manifest has no assets). */
const TEMPLATE_ICON_MD5 = "fef079bc613c67b840a2b602d7d704f3";

/**
 * The icons are public and shipped. Whether the Lab has its OWN icon is a
 * template leftover and lives in block 8 (which the template skips).
 */
/** Where public paths are written: the middleware and, since Dev #496, the frame and Lab lists. */
function publicPathsSource(read) {
  return ["src/middleware.ts", "src/lib/public-paths-rules.ts", "src/lib/public-paths.ts"].map((rel) => read(rel) ?? "").join("\n");
}

function icons(ctx) {
  const out = [];
  // The icons are public, or the phone home screen gets a redirect to the login.
  const middleware = publicPathsSource(ctx.read);
  for (const icon of [
    "/icon.png",
    "/apple-icon.png",
    "/icon-maskable.png",
    "/favicon.ico",
  ])
    if (!middleware.includes(`"${icon}"`))
      out.push(`src/middleware.ts: ${icon} is not in the public paths`);
  if (
    !/^COPY\s+--from=builder\b.*\s\/app\/public\s+\.\/public\s*$/m.test(
      ctx.read("docker/Dockerfile"),
    )
  )
    out.push(
      "docker/Dockerfile: the runtime stage does not copy public/ (COPY --from=builder --chown=node:node /app/public ./public); the maskable icon would answer 404",
    );
  return out;
}

// --- run --------------------------------------------------------------------

export function labBlocks(manifest) {
  return [
    { id: "1", title: "mandatory files", run: mandatoryFileFindings },
    {
      id: "2",
      title: "forbidden files and the repo root",
      run: forbiddenFiles,
    },
    { id: "3", title: "CI workflows", run: ciFindings },
    {
      id: "4",
      title: "no provider, mail or connection SDK, key or host",
      run: providerFindings,
    },
    { id: "5", title: ".env.example", run: envExample },
    { id: "5b", title: "one platform key per purpose", run: platformKeys },
    { id: "5c", title: "one on-behalf verifier", run: onBehalfWrapper },
    { id: "5d", title: "doors pinned to its declared version", run: doorsPin },
    { id: "5e", title: "one shared version everywhere", run: sharedVersions },
    {
      id: "6",
      title: "no hard-coded Suite address",
      run: suiteAddressFindings,
    },
    { id: "6b", title: "self-registration", run: registration },
    { id: "7", title: "both languages, same keys", run: sameKeys },
    { id: "7b", title: 'German says "Sie"', run: formalGerman },
    {
      id: "8",
      title: "template leftovers",
      run: (ctx) => templateLeftovers(ctx, manifest),
    },
    { id: "9", title: "no swallowed failure", run: swallowed },
    { id: "10", title: "docs dated", run: datedDocsFindings },
    {
      id: "10b",
      title: "handover names what is not tested (release)",
      run: (ctx) => releaseHandoverFindings(ctx, manifest),
    },
    { id: "10c", title: "no stale host text", run: staleHostFindings },
    {
      id: "10d",
      title: "exclusions have reasons",
      run: exclusionReasonFindings,
    },
    {
      id: "11",
      title: "no PLATFORM_LLM_* outside the door client",
      run: platformLlmSettings,
    },
    { id: "12", title: "images pinned by digest", run: imagePinFindings },
    { id: "13", title: "closed-pages design", run: design },
    {
      id: "14",
      title: "memory door",
      run: (ctx) =>
        memoryDoorFindings({
          read: ctx.read,
          exists: ctx.exists,
          files: () => codeFilesIn(ctx, ["src"], /\.(ts|tsx|mjs|js)$/),
        }),
    },
    { id: "15", title: "customer surfaces", run: customerSurfaces },
    { id: "16", title: "jobs report to the reporting desk", run: jobReporting },
    { id: "17", title: "server alert calls", run: alertCalls },
    {
      id: "18",
      title: "frame integrity",
      run: (ctx) => frameIntegrityFindings(ctx, manifest),
    },
    { id: "19", title: "runtime pins", run: runtimePinFindings },
    { id: "20", title: "no build-time downloads", run: buildDownloadFindings },
    { id: "21", title: "repo hygiene", run: repoHygieneFindings },
    {
      id: "22",
      title: "deploy and shell scripts",
      run: (ctx) => [...deployFindings(ctx), ...deployConfFindings(ctx)],
    },
    { id: "23", title: "Compose services", run: composeFindings },
    { id: "24", title: "migration folders", run: migrationFindings },
    { id: "25", title: "AI token floor", run: tokenFloorFindings },
    { id: "26", title: "no model ids", run: modelIdFindings },
    {
      id: "27",
      title: "AI door calls only from the door client",
      run: doorCallFindings,
    },
    { id: "28", title: "no own login", run: ownLoginFindings },
    {
      id: "29",
      title: "no request-derived or local addresses",
      run: requestAddressFindings,
    },
    { id: "30", title: "no staff mail, no own push", run: staffMailFindings },
    { id: "31", title: "no local access code", run: accessCodeFindings },
    {
      id: "32",
      title: "key areas and the function catalogue",
      run: keyAreas,
    },
    {
      id: "33",
      title: "notifications only through the notification door",
      run: notifications,
    },
    { id: "34", title: "no personal key in the Lab", run: personalKeys },
    { id: "35", title: "Lab extension points", run: labExtensions },
    {
      id: "36",
      title: "tsx entries name the scripts tsconfig and are load-tested",
      run: tsxEntries,
    },
    {
      id: "icon",
      title: "app icons public and shipped",
      run: icons,
    },
  ];
}

if (isMainModule(import.meta.url)) {
  const args = parseFrameArgs(process.argv.slice(2));
  if (args.error) {
    console.error(`${args.error}\n${args.usage}`);
    process.exit(2);
  }
  if (args.profile === "core") process.exit(runCoreProfile(args.root));

  const root =
    args.root ??
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const release = Boolean(args.release) || isReleasePullRequest();
  const ctx = createContext(root, { release });
  // Block 24 checks the migration baseline against the branch this change
  // goes into (a release pull request: develop; see migrationBaseBranch).
  const base = migrationBaseBranch(args);
  if (base) ctx.migrationBase = baseMigrationFolders(root, base);
  else if (ctx.exists(MIGRATION_BASELINE))
    console.error(
      `note: no base branch (--base <branch> or GITHUB_BASE_REF), so block 24 does not check that ${MIGRATION_BASELINE} lists only merged migrations; the pull request does`,
    );
  // No finding: the types that claim they never wrote into The Brain, for the review.
  for (const line of neverWroteNotes(ctx)) console.error(line);
  const results = runBlocks(ctx, labBlocks(loadFrameManifest()));
  if (args.json) {
    console.log(jsonReport(results, ctx));
    process.exit(results.some((r) => r.status === "fail") ? 1 : 0);
  }
  const { out, err, exitCode } = formatReport(results, ctx);
  if (out) console.log(out);
  if (err) console.error(err);
  process.exit(exitCode);
}
