#!/usr/bin/env node
/**
 * Frame integrity (block 18 of scripts/check-frame.mjs) and the data other
 * blocks compare a Lab with: scripts/support/frame-manifest.json.
 *
 *   node scripts/support/frame-manifest.mjs --write     (template only)
 *   node scripts/support/frame-manifest.mjs --list --root <lab> [--json]
 *   node scripts/support/frame-manifest.mjs --list --root <lab> --show <file>
 *
 * `--list` is for a Lab that is about to take the frame, run from a checkout
 * of the template: one line per frame file, `same`, `changed`, `missing` or
 * `allowed edit`, by the same comparison as block 18. `--show` prints one
 * frame file as the Lab has to carry it, with the Lab's names. Both only
 * read: the frame files, `src/lib/lab.ts`, `package.json` and the list of
 * shared modules, never a settings file. A list is no check, so what it finds
 * never changes the exit code; 1 = refused, 2 = wrong usage.
 *
 * FRAME_FILES are the frame files a Lab must keep byte for byte (after its
 * rename): a file is listed only if docs and CLAUDE.md say "never change" AND
 * it holds no list or vocabulary the Lab fills. A Lab need goes into
 * docs/OFFEN.md; a frame file changes only by taking the template's version.
 *
 * Deliberately NOT listed (each with its reason):
 *   src/lib/scopes.ts                          LAB_SCOPES: the Lab's own scopes
 *   src/lib/access/registry.ts                 the Lab's own things that carry an access list (block 31)
 *   src/lib/access/company-keys.ts             the table and columns of the Lab's company keys
 *   src/lib/access/lab-principals.ts           the groups only this Lab knows (block 31)
 *   src/lib/access/machine-groups.ts           the names of own groups that machines carry
 *   src/lib/access/hooks.ts                    what this Lab does when a list changes (its followers for The Brain)
 *   src/lib/access/labels.ts                   how far each thing of a list reaches, typed on the Lab's own model
 *   src/server/access-exclusions.ts            the Lab's functions without a level, each with its reason
 *   src/server/access/sources.ts               whom this Lab asks about people who are not here (audienceSources)
 *                                              and about who uses a thing (pendingSources.products, otherProducts)
 *   src/server/access/products.ts              USING_PRODUCTS: which products can use a thing of this Lab;
 *                                              tests/unit/access-products.test.ts goes with it
 *   src/server/access/service.ts               the Lab's wiring of the access service
 *   tests/leak/**, tests/db/**                 they run on the Lab's own things, register-door.test.ts among them
 *   tests/unit/key-refusals.test.ts            drives the doors of the example things
 *   tests/unit/thing-links.test.ts             reads the Lab's own outbox and routes, and does not type check
 *                                              in a Lab without things
 *   tests/unit/ci-node.test.ts                 runs on the fixtures of the template's frame check
 *   tests/access-migration/**                  the Lab's own move: its map, its settings, its open-writes
 *   src/server/access-unfiltered.ts            the Lab's queries without the access filter, each with its reason
 *   src/server/access/sees-hidden.ts           the Lab's queries that also find the trash and locked rows, each with its reason
 *   src/server/pause-open-doors.ts             the Lab's doors while the writes are closed, each with its reason
 *   src/lib/audit.ts                           the Lab's default object type
 *   src/lib/platform/access.ts                 OBJECT_TYPES: the Lab's own object types
 *   src/lib/platform/memory.ts                 the Lab's memory reference prefixes
 *   src/server/jobs/heartbeat.ts               SCHEDULED_JOBS: the Lab's own jobs
 *   docker/**, ops/** (except the two deploy scripts), .env.example   the Lab adds its own variables and jobs; blocks 5, 22, 23 check the rules
 *   ops/deploy/deploy.conf                     the Lab's extra services and mail declaration (block 22)
 *   src/app/globals.css, src/lib/lab.ts, src/lib/lab-nav.tsx   the Lab's own theme additions, name and pages
 *   generated shared copies                    blocks 5d, 5e and the shared check action
 *   src/lib/areas.ts, src/lib/notification-types.ts   the Lab's own areas and notification types (blocks 32, 33)
 *   src/lib/health-extra.ts                    the Lab's own health fields (block 35, check 35d)
 *   src/lib/lab-error-codes.ts                 the Lab's own stable error codes (block 35, check 35k)
 *   src/lib/describe-extra.ts                  the Lab's own extra rights for describe (block 35, check 35l)
 *   src/lib/public-paths.ts                    the Lab's own public paths (block 35, check 35c)
 *   src/lib/retired-tables.ts                  the Lab's retired notification tables (block 33)
 *   src/server/services/platform-export-files.ts   the Lab's own export files (block 35, check 35b)
 *   src/server/function-catalogue.ts           `vocabulary`: the legacy scope names the Lab still checks
 *
 * The one allowed edit of a frame file (CLAUDE.md section 1, docs/FRAME.md
 * 9.7): a Lab without internal member events removes the notification-types
 * block from src/instrumentation.ts. ALLOWED_EDITS holds that file's digest
 * with the block removed as well; block 18 accepts it only while
 * src/lib/notification-types.ts does not exist (block 33 holds the rest).
 *
 * Digests are sha256 over the text with LF line endings, after the Lab's
 * names are turned back into the template's (`LAB_NAME` -> the template's
 * display name, `LAB_KEY` upper case -> the template's key in upper case,
 * `LAB_KEY` -> the template's key; whole names, longest first): the inverse
 * of `npm run rename`.
 *
 * This file names the template's key and display name only through
 * `TEMPLATE` (built from parts), never as a plain word: `npm run rename`
 * would otherwise turn them into the Lab's own name in a Lab's copy, and the
 * refusal below would name the Lab where the template is meant.
 *
 * The manifest is read next to the RUNNING check, never from `--root`: in a
 * Lab's CI it compares with the frame that Lab took; run from a fresh
 * template checkout with `--root <lab>` it compares with the newest frame.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { codeOnly, createContext, isMainModule } from "./driver.mjs";

export const FRAME_FILES = [
  "src/lib/auth.ts",
  "src/lib/jwt-guard.ts",
  "src/lib/rbac.ts",
  "src/lib/platform-access.ts",
  "src/lib/api-auth.ts",
  "src/lib/api-keys.ts",
  "src/lib/credential.ts",
  "src/lib/bearer-door.ts",
  "src/lib/lab-platform-door.ts",
  "src/lib/request-host.ts",
  "src/lib/customer-host.ts",
  "src/middleware.ts",
  "src/lib/api-errors.ts",
  "src/lib/self-address.ts",
  "src/lib/customer-colour.ts",
  "src/lib/confirm.ts",
  "src/components/frame/CustomerColour.tsx",
  "src/components/frame/ConfirmForm.tsx",
  "src/components/access/access-client.tsx",
  "src/components/access/access-endpoint.ts",
  "src/components/access/access-server.ts",
  "src/components/access/error-key.ts",
  "src/components/access/paused-page.tsx",
  "src/components/access/trash-list.tsx",
  "src/components/access/trash-types.ts",
  "src/lib/public-paths-rules.ts",
  "src/lib/access/action-guard.ts",
  "src/lib/access/after-commit.ts",
  "src/lib/access/brain-follow.ts",
  "src/lib/access/brain-marks.ts",
  "src/lib/access/brain-target.ts",
  "src/lib/access/container.ts",
  "src/lib/access/executor.ts",
  "src/lib/access/export-rows.ts",
  "src/lib/access/export-scope.ts",
  "src/lib/access/hand-over.ts",
  "src/lib/access/jobs-wait.ts",
  "src/lib/access/load.ts",
  "src/lib/access/loop.ts",
  "src/lib/access/maintenance.ts",
  "src/lib/access/owned-by.ts",
  "src/lib/access/ownership.ts",
  "src/lib/access/paused-response.ts",
  "src/lib/access/people.ts",
  "src/lib/access/platform.ts",
  "src/lib/access/pointing.ts",
  "src/lib/access/public-follows.ts",
  "src/lib/access/public-switch.ts",
  "src/lib/access/write.ts",
  "src/lib/embed-framing.ts",
  "src/lib/mcp/legacy-tools.ts",
  "src/lib/zip-stream.ts",
  "src/lib/platform/mail-door.ts",
  "src/lib/organisation-id.ts",
  "src/lib/organisation-name.ts",
  "ops/deploy/staging-auto-deploy.sh",
  "ops/deploy/production-deploy.sh",
  "src/lib/service-errors.ts",
  "src/lib/rate-limit.ts",
  "src/lib/actor.ts",
  "src/lib/subject-erasure.ts",
  "src/lib/frame.ts",
  "src/lib/suite-url.ts",
  "src/lib/session-cookies.ts",
  "src/instrumentation.ts",
  "src/lib/platform/brain-status.ts",
  "src/lib/platform/connections.ts",
  "src/lib/platform/customer-mail.ts",
  "src/lib/platform/door.ts",
  "src/lib/platform/embeddings.ts",
  "src/lib/platform/llm.ts",
  "src/lib/platform/mail.ts",
  "src/lib/platform/media.ts",
  "src/lib/platform/on-behalf.ts",
  "src/lib/platform/operator.ts",
  "src/lib/platform/ops.ts",
  "src/lib/platform/register.ts",
  "src/lib/platform/function-catalogue.ts",
  "src/lib/tool-door/call-log.ts",
  "src/lib/tool-door/describe.ts",
  "src/lib/tool-door/host.ts",
  "src/lib/tool-door/key-exchange.ts",
  "src/lib/tool-door/lab-client.ts",
  "src/lib/tool-door/markers.ts",
  "src/lib/tool-door/obo-door.ts",
  "src/lib/tool-door/release-gate.ts",
  "src/server/machine-door.ts",
  "src/server/access/keys-without-maker.ts",
  "src/server/jobs/run-job.ts",
  "src/server/jobs/alert.ts",
  "src/server/jobs/deletion-guard.ts",
  "src/server/jobs/contract-edges.ts",
  "src/server/jobs/access-jobs.ts",
  "src/server/jobs/access-purge.ts",
  "src/server/jobs/access-reconcile.ts",
  "scripts/simulate.ts",
  "src/app/api/access/[...path]/route.ts",
  "src/app/api/platform/access/[...path]/route.ts",
  "src/app/api/platform/offboarding/[...path]/route.ts",
  "src/app/api/platform/brain-status/route.ts",
  "src/app/api/platform/export/route.ts",
  "src/app/api/platform/member/route.ts",
  "src/app/api/platform/organisation/route.ts",
  "src/app/api/platform/reassign-owner/route.ts",
  "src/app/api/mcp/route.ts",
  "src/app/api/mcp/describe/route.ts",
  "src/app/api/health/route.ts",
  "src/app/api/embed-policy/route.ts",
  "src/app/api/v1/functions.json/route.ts",
  "src/app/api/platform-notifications/[...path]/route.ts",
  "src/app/kein-zugriff/page.tsx",
  "src/app/kein-zugriff/layout.tsx",
  "src/app/(app)/layout.tsx",
  "src/app/(app)/error.tsx",
  "src/app/(app)/not-found.tsx",
  "src/app/not-found.tsx",
  "src/app/error.tsx",
  ".github/workflows/ci.yml",
  ".github/workflows/contract-check.yml",
  ".github/workflows/relock.yml",
  "scripts/rename-lab.mjs",
  "scripts/check-frame.mjs",
  "scripts/support/alert-calls.mjs",
  "scripts/support/core-profile.mjs",
  "scripts/support/customer-surfaces.mjs",
  "scripts/support/doors-pin.mjs",
  "scripts/support/doors-pins-generate.mjs",
  "scripts/support/doors-pins.json",
  "scripts/support/frame-manifest.mjs",
  "scripts/support/frame-rules.mjs",
  "scripts/support/informal-address.mjs",
  "scripts/support/job-reporting.mjs",
  "scripts/support/lab-extensions.mjs",
  "scripts/support/memory-door.mjs",
  "scripts/support/messages.mjs",
  "tests/support/brain-after-move.ts",
  "tests/support/brain-contract.ts",
  "tests/support/brain-wiring-check.ts",
  "tests/support/fake-brain.ts",
  "tests/support/hidden-check.ts",
  "tests/support/lab-groups-check.ts",
  "tests/support/made-from-check.ts",
  "tests/support/outside.ts",
  "tests/support/pause-check.ts",
  "tests/support/people-check.ts",
  "tests/support/pointing-probe.ts",
  "tests/support/registry-imports.ts",
  "tests/unit/access-wiring.test.ts",
  "tests/unit/brain-address.test.ts",
  "LICENSE",
];

/**
 * `text` without the notification-types registration: the block
 * `if (process.env.NEXT_RUNTIME === "nodejs") { ... registerNotificationTypes ... }`,
 * the `//` comment lines right above it, and item 5 of the header comment
 * (from the line ` * 5. The notification types` up to the line that closes the comment).
 * Blank lines are dropped, so the digest does not depend on how the gap was
 * closed.
 */
export function withoutNotificationRegistration(text) {
  const lines = String(text).split("\n");
  let kept = lines;
  const start = lines.findIndex((l) =>
    /^\s*if \(process\.env\.NEXT_RUNTIME === "nodejs"\) \{\s*$/.test(l),
  );
  if (start !== -1) {
    const indent = lines[start].match(/^\s*/)[0];
    const end = lines.findIndex((l, i) => i > start && l === `${indent}}`);
    if (
      end !== -1 &&
      lines
        .slice(start, end)
        .some((l) => l.includes("registerNotificationTypes"))
    ) {
      let from = start;
      while (from > 0 && /^\s*\/\//.test(lines[from - 1])) from -= 1;
      kept = [...lines.slice(0, from), ...lines.slice(end + 1)];
      const item = kept.findIndex((l) =>
        /^ \* 5\. The notification types/.test(l),
      );
      const close = kept.findIndex((l, i) => i > item && /^ \*\/\s*$/.test(l));
      if (item !== -1 && close !== -1)
        kept = [...kept.slice(0, item), ...kept.slice(close)];
    }
  }
  return kept.filter((l) => l.trim() !== "").join("\n");
}

/**
 * The one allowed edit per frame file: a reducer the template's text and the
 * Lab's text both go through, and the condition (on the Lab) under which the
 * reduced digests may match instead of the full one.
 */
export const ALLOWED_EDITS = {
  "src/instrumentation.ts": {
    reduce: withoutNotificationRegistration,
    when: (ctx) =>
      !ctx.exists("src/lib/notification-types.ts") &&
      !/\bregisterNotificationTypes\s*\(/.test(
        codeOnly(ctx.read("src/instrumentation.ts")),
      ),
    what: "the notification-types registration removed (a Lab without member events, docs/FRAME.md 9.7)",
  },
};

/** Every other scripts/support/*.mjs of the check is pinned too (added at write time). */
const SUPPORT_DIR = "scripts/support";

/** The template's icons: a real Lab must ship its own (icon block). */
export const TEMPLATE_ASSETS = [
  "src/app/icon.png",
  "src/app/apple-icon.png",
  "src/app/favicon.ico",
  "public/icon-maskable.png",
];

/** The template's example object Note: a real Lab replaces or deletes it (block 8). */
export const EXAMPLE_FILES = [
  "src/server/services/notes.ts",
  "src/server/schemas/notes.ts",
  "src/server/actions/notes.ts",
  "src/server/services/note-sections.ts",
  "src/server/services/note-public.ts",
  "src/server/services/note-summary.ts",
  "src/server/schemas/note-sections.ts",
  "src/server/actions/note-sections.ts",
  "src/app/(app)/notes/page.tsx",
  "src/app/(app)/notes/[noteId]/page.tsx",
  "src/app/(app)/notes/sections/[sectionId]/page.tsx",
  "src/app/p/[id]/page.tsx",
  "src/app/api/v1/notes/route.ts",
  "src/app/api/v1/notes/[noteId]/route.ts",
  "src/app/api/v1/worker/expire-notes/route.ts",
  "src/components/notes/note-error.tsx",
  "src/components/notes/note-sections.tsx",
  "src/components/notes/summarise-button.tsx",
];

const TEMPLATE = {
  key: ["example", "lab"].join(""),
  name: ["Example", "Lab"].join(""),
};

/** A reference to the shared check action at one release, or at a full commit before its tag exists. */
export const SHARED_CHECK_REF =
  /(beyondles-ai\/beyondles-shared\/check@)(?:v\d+\.\d+\.\d+|[0-9a-f]{40})\b/g;

/**
 * Text with LF endings, the shared check release replaced by a placeholder (a
 * Lab on another shared release keeps the same frame files; block 5e keeps
 * that release one version everywhere) and the Lab's names turned back into
 * the template's.
 */
export function normaliseText(text, { labKey, labName } = {}) {
  let out = String(text)
    .replace(/\r\n/g, "\n")
    .replace(SHARED_CHECK_REF, "$1<shared-version>");
  if (labKey && labKey !== TEMPLATE.key) {
    const pairs = [
      [labName, TEMPLATE.name],
      [labKey.toUpperCase(), TEMPLATE.key.toUpperCase()],
      [labKey, TEMPLATE.key],
    ]
      .filter(([from]) => from)
      .sort((a, b) => b[0].length - a[0].length);
    // Whole names only: a key that is the tail of a longer word must not turn
    // that word back into the template's name. Upper case is bounded by
    // upper-case letters, the key and the name by lower-case ones, so
    // compounds such as `<KEY>_URL` or `<key>Url` still map.
    const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    for (const [from, to] of pairs) {
      const letters = from === from.toUpperCase() ? "A-Z" : "a-z";
      out = out.replace(
        new RegExp(`(?<![${letters}])${escape(from)}(?![${letters}])`, "g"),
        () => to,
      );
    }
  }
  return out;
}

/** The frame files `npm run rename` leaves alone: they name the template itself. */
export const NOT_RENAMED = [
  "scripts/rename-lab.mjs",
  "scripts/check-frame.mjs",
];

/**
 * The other direction of `normaliseText`: the template's text as a Lab carries
 * it, as `npm run rename` writes it. `normaliseText` of the result is
 * `normaliseText` of the text. The pinned shared check stays as it is here.
 */
export function textWithLabNames(text, { labKey, labName }) {
  const out = String(text).replace(/\r\n/g, "\n");
  if (labKey === TEMPLATE.key) return out;
  // Functions: a display name with a dollar sign goes in as it is written.
  return out
    .replaceAll(TEMPLATE.key, () => labKey)
    .replaceAll(TEMPLATE.name, () => labName)
    .replaceAll(TEMPLATE.key.toUpperCase(), () => labKey.toUpperCase());
}

export const sha256 = (text) =>
  createHash("sha256").update(text, "utf8").digest("hex");
const md5 = (buffer) => createHash("md5").update(buffer).digest("hex");

/** The "## Not tested" section of docs/HANDOVER.md (heading to next "## "), trimmed. */
export function notTestedSection(text) {
  const lines = String(text).replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((l) => /^## Not tested\s*$/.test(l));
  if (start === -1) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^## /.test(l));
  return (end === -1 ? rest : rest.slice(0, end)).join("\n").trim();
}

/** The manifest of the template at `root` (see the file header). */
export function computeFrameManifest(root, { supportFiles } = {}) {
  const read = (rel) =>
    readFileSync(path.join(root, ...rel.split("/")), "utf8");
  const has = (rel) => existsSync(path.join(root, ...rel.split("/")));
  const support = (supportFiles ?? []).filter(
    (rel) =>
      rel.startsWith(`${SUPPORT_DIR}/`) &&
      /\.(mjs|json|ts)$/.test(rel) &&
      !rel.endsWith("/frame-manifest.json"),
  );
  const list = [...new Set([...FRAME_FILES, ...support])].filter(has).sort();
  const files = Object.fromEntries(
    list.map((rel) => [rel, sha256(normaliseText(read(rel)))]),
  );
  const templateAssets = Object.fromEntries(
    TEMPLATE_ASSETS.filter(has).map((rel) => [
      rel,
      md5(readFileSync(path.join(root, ...rel.split("/")))),
    ]),
  );
  const example = Object.fromEntries(
    EXAMPLE_FILES.filter(has).map((rel) => [
      rel,
      sha256(normaliseText(read(rel))),
    ]),
  );
  const allowedEdits = Object.fromEntries(
    Object.entries(ALLOWED_EDITS)
      .filter(([rel]) => has(rel))
      .map(([rel, edit]) => [
        rel,
        sha256(edit.reduce(normaliseText(read(rel)))),
      ]),
  );
  const section = has("docs/HANDOVER.md")
    ? notTestedSection(read("docs/HANDOVER.md"))
    : null;
  return {
    about:
      "Frame files a Lab keeps byte for byte (block 18) and the template's icons, example and handover text. Generated by `node scripts/support/frame-manifest.mjs --write` in the template; never edit by hand, take the template's file.",
    files,
    allowedEdits,
    templateAssets,
    example,
    handoverNotTested: section === null ? null : sha256(section),
  };
}

let cached;
/** The manifest next to the running check, or null when it is missing. */
export function loadFrameManifest() {
  if (cached !== undefined) return cached;
  try {
    cached = JSON.parse(
      readFileSync(new URL("./frame-manifest.json", import.meta.url), "utf8"),
    );
  } catch {
    cached = null;
  }
  return cached;
}

/**
 * `[{ file, state }]` of every frame file of the manifest in the Lab behind
 * `ctx`: `same`, `changed`, `missing`, or `allowed edit` for the one edit of
 * ALLOWED_EDITS. The one comparison: block 18 and `--list` both read it.
 */
export function frameFileStates(ctx, manifest) {
  const names = { labKey: ctx.labKey, labName: ctx.labName };
  const stateOf = (rel, expected) => {
    if (!ctx.exists(rel)) return "missing";
    const text = normaliseText(ctx.read(rel), names);
    if (sha256(text) === expected) return "same";
    const edit = ALLOWED_EDITS[rel];
    const reduced = manifest.allowedEdits?.[rel];
    return edit &&
      reduced &&
      edit.when(ctx) &&
      sha256(edit.reduce(text)) === reduced
      ? "allowed edit"
      : "changed";
  };
  return Object.entries(manifest.files).map(([file, expected]) => ({
    file,
    state: stateOf(file, expected),
  }));
}

/**
 * Block 18: every listed frame file exists and its normalised digest is the
 * template's. `ctx` is the driver context; `manifest` the parsed JSON.
 */
export function frameIntegrityFindings(ctx, manifest) {
  if (!manifest?.files)
    return [
      "scripts/support/frame-manifest.json is missing next to the frame check: take the template's scripts/support folder",
    ];
  const out = [];
  for (const { file, state } of frameFileStates(ctx, manifest)) {
    if (state === "missing")
      out.push(`frame file missing: ${file}. Take the template's file`);
    if (state === "changed") {
      const edit = ALLOWED_EDITS[file];
      out.push(
        `frame file differs from the template: ${file}. Take the template's file; a Lab need goes into docs/OFFEN.md, never into the frame file${edit ? ` (the one allowed edit: ${edit.what})` : ""}`,
      );
    }
  }
  // The frame check's own folder holds the template's files only: every rule
  // skips it, so an extra file there would be code nobody checks.
  for (const rel of ctx.files)
    if (
      rel.startsWith(`${SUPPORT_DIR}/`) &&
      rel !== `${SUPPORT_DIR}/frame-manifest.json` &&
      !Object.hasOwn(manifest.files, rel)
    )
      out.push(
        `${rel} is not a file of the frame check: ${SUPPORT_DIR}/ holds the template's files only (no rule checks that folder). Move the Lab's own script to scripts/`,
      );
  return out;
}

/** Is `root` the template (or an export of it), and not a Lab made from it? */
function isTemplateTree(root) {
  const text = (rel) => {
    const file = path.join(root, ...rel.split("/"));
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  };
  const labKey = (text("src/lib/lab.ts").match(/LAB_KEY\s*=\s*"([^"]+)"/) ??
    [])[1];
  const pkg = JSON.parse(text("package.json"));
  return labKey === TEMPLATE.key && /\btemplate\b/.test(pkg.description ?? "");
}

const USAGE = [
  "usage: node scripts/support/frame-manifest.mjs --write   (in the template repository only)",
  "       node scripts/support/frame-manifest.mjs --list --root <lab> [--json] [--show <file>]   (from a checkout of the template)",
].join("\n");

/** Ends the run with a sentence on stderr. */
function stop(code, message) {
  console.error(message);
  process.exit(code);
}

function writeManifest(root) {
  if (!isTemplateTree(root))
    stop(
      1,
      `refused: only the template (LAB_KEY ${TEMPLATE.key}, package description names the template) writes the frame manifest; a Lab takes the template's file`,
    );
  const missing = [...FRAME_FILES, ...EXAMPLE_FILES].filter(
    (rel) => !existsSync(path.join(root, ...rel.split("/"))),
  );
  if (missing.length > 0)
    stop(
      1,
      `refused: listed but not on disk, so nothing would pin them:\n  ${missing.join("\n  ")}`,
    );
  const supportFiles = readdirSync(
    path.join(root, ...SUPPORT_DIR.split("/")),
  ).map((n) => `${SUPPORT_DIR}/${n}`);
  const manifest = computeFrameManifest(root, { supportFiles });
  const out = fileURLToPath(new URL("./frame-manifest.json", import.meta.url));
  writeFileSync(out, JSON.stringify(manifest, null, 2) + "\n");
  console.log(
    `wrote ${out}: ${Object.keys(manifest.files).length} frame files, ${Object.keys(manifest.example).length} example files`,
  );
}

function listFrame(template, { root, json, show }) {
  if (!isTemplateTree(template))
    stop(
      1,
      "refused: only the template lists its frame; run this script from a checkout of the template and name the Lab with --root",
    );
  const manifest = loadFrameManifest();
  if (!manifest?.files)
    stop(1, "refused: scripts/support/frame-manifest.json is missing here");
  // No file list: nothing of the Lab is walked, only what is asked for is read.
  const ctx = createContext(path.resolve(root), { files: [], template: false });
  const { labKey, labName } = ctx;
  if (!ctx.exists("src/lib/lab.ts") || !labKey || !labName)
    stop(
      1,
      `refused: ${root} is no Lab, src/lib/lab.ts does not name LAB_KEY and LAB_NAME`,
    );
  if (show !== undefined) {
    // The list decides, not the path: nothing else is ever read or shown.
    if (!Object.hasOwn(manifest.files, show))
      stop(
        1,
        `refused: ${JSON.stringify(show)} is no frame file; --list names them`,
      );
    const text = readFileSync(path.join(template, ...show.split("/")), "utf8");
    process.stdout.write(
      NOT_RENAMED.includes(show)
        ? text.replace(/\r\n/g, "\n")
        : textWithLabNames(text, { labKey, labName }),
    );
    return;
  }
  const files = frameFileStates(ctx, manifest);
  process.stdout.write(
    json
      ? `${JSON.stringify({ labKey, labName, files }, null, 2)}\n`
      : files
          .map(({ file, state }) => `${state.padEnd(12)} ${file}\n`)
          .join(""),
  );
}

if (isMainModule(import.meta.url)) {
  const root = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
  );
  const args = process.argv.slice(2);
  /** The word after an option; `undefined` when the option is not there. */
  const valueOf = (option) => {
    const at = args.indexOf(option);
    if (at === -1) return undefined;
    return args[at + 1] ?? stop(2, USAGE);
  };
  if (args.length === 1 && args[0] === "--write") writeManifest(root);
  else if (args.includes("--list") && !args.includes("--write")) {
    const lab = valueOf("--root");
    if (!lab) stop(2, USAGE);
    listFrame(root, {
      root: lab,
      json: args.includes("--json"),
      show: valueOf("--show"),
    });
  } else stop(2, USAGE);
}
