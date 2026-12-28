/**
 * Block 1 of the frame check: the files every Lab carries. Each must exist
 * and must not be empty (an empty file passes every existence test and
 * protects nothing).
 *
 * Never list `src/app/(app)/loading.tsx`: a group-wide loading boundary turns
 * notFound() into HTTP 200, so block 13 FORBIDS it (a unit test guards this).
 */
export const MANDATORY_FILES = [
  "docker/Dockerfile",
  "docker/docker-compose.yml",
  "docker/compose.staging.yml",
  ".github/workflows/ci.yml",
  ".env.example",
  "src/lib/lab.ts",
  "src/lib/auth.ts",
  "src/lib/jwt-guard.ts",
  "src/lib/scopes.ts",
  "src/lib/rate-limit.ts",
  "src/lib/subject-erasure.ts",
  "src/lib/platform-reassign-auth.ts",
  "src/lib/platform/customer-mail.ts",
  "src/middleware.ts",
  "src/instrumentation.ts",
  // Self-registration at the platform registry.
  "src/lib/platform/register.ts",
  "src/app/api/health/route.ts",
  "src/app/api/platform/export/route.ts",
  // The Lab side of the contract edge `brain-memory-recall`.
  "src/app/api/platform/brain-status/route.ts",
  "src/app/api/platform/organisation/route.ts",
  "src/server/services/platform-delete.ts",
  "tests/unit/platform-delete-coverage.test.ts",
  "tests/unit/platform-export-coverage.test.ts",
  "src/app/api/platform/member/route.ts",
  "src/server/services/platform-delete-member.ts",
  "tests/unit/platform-delete-member-coverage.test.ts",
  "src/app/api/mcp/route.ts",
  "src/app/api/mcp/describe/route.ts",
  "src/app/api/platform/reassign-owner/route.ts",
  "src/app/api/v1/openapi.json/route.ts",
  // Key areas and the function catalogue (docs/FRAME.md 5.3a, block 32).
  "src/lib/areas.ts",
  "src/server/function-catalogue.ts",
  "src/lib/platform/function-catalogue.ts",
  "src/app/api/v1/functions.json/route.ts",
  "tests/unit/key-areas.test.ts",
  "tests/unit/function-catalogue.test.ts",
  // The Suite's session cookies under the names of this environment
  // (docs/FRAME.md 2, block 28).
  "src/lib/session-cookies.ts",
  "tests/unit/session-cookies.test.ts",
  // Check 35f: an unlisted host is never a customer domain (docs/FRAME.md 7c).
  "src/lib/customer-domains.ts",
  // Checks 35h and 35i: the Lab-owned registrations of extra bearer tokens and platform routes.
  "src/lib/bearer-verifiers.ts",
  "src/lib/lab-platform-routes.ts",
  "tests/unit/bearer-verifiers.test.ts",
  "tests/unit/lab-platform-door.test.ts",
  "tests/unit/customer-domains.test.ts",
  // The address of The Brain against the platform's, asked of the Lab's own
  // `brainAddressProblem` (docs/FRAME.md 4a): host and port, nothing cut off.
  "tests/unit/brain-address.test.ts",
  // The notification bell's same-origin route and its test (docs/FRAME.md 9.7,
  // block 33). The type list is optional: a Lab without member events deletes it.
  "src/app/api/platform-notifications/[...path]/route.ts",
  "tests/unit/notifications.test.ts",
  // The door code is the shared module `doors` (beyondles-shared), generated
  // into src/lib/doors and pinned by block 5d. The Lab keeps its manifest,
  // scopes, settings and the thin wrappers.
  "src/lib/doors/.shared-version",
  "src/lib/doors/door-contract.md",
  "src/lib/doors/on-behalf.ts",
  "src/lib/doors/tool-door/markers.ts",
  "src/lib/doors/tool-door/obo-door.ts",
  "src/lib/doors/tool-door/release-gate.ts",
  "src/lib/platform/on-behalf.ts",
  "src/lib/tool-door/host.ts",
  "src/lib/tool-door/key-exchange.ts",
  "tests/unit/tool-catalog.test.ts",
  "tests/unit/scopes.test.ts",
  "tests/unit/deployment-env.test.ts",
  // Headless by construction: the manifest, its parity test and the generated
  // exclusions list.
  "src/server/functions.manifest.ts",
  "src/server/machine-door.ts",
  "tests/unit/parity.test.ts",
  "docs/EXCLUSIONS.md",
  "src/app/icon.png",
  "src/app/apple-icon.png",
  "src/app/favicon.ico",
  "public/icon-maskable.png",
  // Fonts are bundled (block 20); their licences travel with them.
  "src/app/fonts/OFL-Inter.txt",
  "src/app/fonts/OFL-Poppins.txt",
  // Own app icon per Lab: source and render script.
  "design/app-icon.svg",
  "scripts/render-icons.mjs",
  "src/app/kein-zugriff/page.tsx",
  // Closed-pages design: the shared frame (app-shell), the signed-in layout
  // that renders it, the states of the signed-in area, the no-access layout
  // and the server-side Suite links. Block 13 checks what they contain.
  "src/components/app-shell/index.ts",
  "src/components/app-shell/app-shell.css",
  "src/components/app-shell/.shared-version",
  "src/app/(app)/layout.tsx",
  "src/app/(app)/error.tsx",
  "src/app/(app)/not-found.tsx",
  "src/app/not-found.tsx",
  "src/lib/lab-nav.tsx",
  "src/app/kein-zugriff/layout.tsx",
  "src/app/globals.css",
  "src/lib/frame.ts",
  "src/lib/suite-url.ts",
  "tests/unit/app-shell-frame.test.ts",
  "mcp/package.json",
  "mcp/server.mjs",
  "docs/OFFEN.md",
  "README.md",
  // Builder guidance: the template teaches people and AI agents building a Lab.
  "CLAUDE.md",
  "AGENTS.md",
  "docs/BUILDING.md",
  "docs/SUBMISSION.md",
  "docs/HANDOVER.md",
  // Job frame, alert, heartbeat, deletion guards, retention, handover.
  "src/server/jobs/run-job.ts",
  "src/server/jobs/alert.ts",
  "src/lib/platform/ops.ts",
  "src/server/jobs/heartbeat.ts",
  "src/server/jobs/deletion-guard.ts",
  "src/server/retention/registry.ts",
  "src/server/retention/redaction.ts",
  "tests/unit/jobs.test.ts",
  "tests/unit/retention.test.ts",
  "tests/unit/locale.test.ts",
  "docs/RETENTION.md",
  "src/server/jobs/contract-edges.ts",
  "scripts/contract-check.ts",
  ".github/workflows/contract-check.yml",
  "src/server/jobs/simulation.ts",
  "scripts/simulate.ts",
  "docs/SIMULATION.md",
];

/**
 * Frame files that only do something through a test of the Lab: `[file, test]`.
 * The test may carry the Lab's own lists, so no digest holds it, and without this
 * line a Lab could take the check and leave out what runs it. A Lab that has not
 * taken the file yet does not need the test.
 */
export const RUN_BY_A_TEST = [
  ["tests/support/pause-check.ts", "tests/unit/pause-doors.test.ts"],
  ["tests/support/hidden-check.ts", "tests/unit/hidden-rows.test.ts"],
  ["src/server/jobs/access-jobs.ts", "tests/unit/access-jobs.test.ts"],
];

/**
 * Owner decision D4 (2026-12-01): the scheduled caller of the example's
 * expiry job is mandatory only while the Lab still has the Notes example,
 * read from prisma/schema.prisma (a `model Note` or a table mapped to
 * "notes"). A Lab that replaced Note with its own objects does not need it.
 */
export const NOTES_EXPIRY_CRON = "ops/cron/expire-notes.sh";

/** Does the schema text still hold the template's Notes example? */
export function hasNotesExample(schema) {
  const code = String(schema)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");
  return (
    /^\s*model\s+Note\s*\{/m.test(code) ||
    /@@map\(\s*["']notes["']\s*\)/.test(code)
  );
}

export function mandatoryFileFindings(ctx) {
  const out = [];
  const notes = hasNotesExample(ctx.read("prisma/schema.prisma"));
  for (const rel of notes
    ? [...MANDATORY_FILES, NOTES_EXPIRY_CRON]
    : MANDATORY_FILES) {
    const buf = ctx.readBuffer(rel);
    if (buf === null && rel === NOTES_EXPIRY_CRON)
      out.push(
        `missing mandatory file: ${rel} (take it from the template): prisma/schema.prisma still has the Notes example, and its expiry job needs this scheduled caller. A Lab that replaced Note with its own objects needs neither`,
      );
    else if (buf === null)
      out.push(`missing mandatory file: ${rel} (take it from the template)`);
    else if (buf.length === 0)
      out.push(`mandatory file is empty: ${rel} (take the template's file)`);
  }
  for (const [file, test] of RUN_BY_A_TEST) {
    if (ctx.readBuffer(file) === null) continue;
    const buf = ctx.readBuffer(test);
    if (buf === null)
      out.push(
        `missing mandatory file: ${test} (take it from the template): it runs ${file}, which says nothing without it`,
      );
    else if (buf.length === 0)
      out.push(`mandatory file is empty: ${test} (take the template's file)`);
  }
  return out;
}
