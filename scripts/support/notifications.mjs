/**
 * Block 33 of check-frame (docs/FRAME.md 9.7, Dev #474): internal notifications
 * to signed-in members go through ONE door, the platform's notification door,
 * with the shared `notify()`. The person sees them in the bell of the shared
 * frame and sets everything in the Suite profile. So a Lab must not:
 *
 *  - push to a phone itself (ntfy is the operator channel only),
 *  - send browser push itself (a service worker and the subscriptions live on
 *    the Suite origin only; the `web-push` package is the platform's),
 *  - call `/api/v1/notify` with its own fetch (the shared `notify()` knows the
 *    envelope, the result union and never throws),
 *  - keep its own notification, inbox or push-subscription table.
 *
 * And it must carry what makes the bell work: the shared module, the
 * same-origin route, the layout prop, the public path in the middleware, the
 * type registration at start and the unit test.
 *
 * Text rules on purpose (no parser): comments are blanked first, so a comment
 * may NAME a rule. A finding is a line of code.
 */

export const NOTIFICATION_REQUIRED_FILES = [
  "src/lib/notifications/core/notify.ts",
  "src/lib/notifications/core/types-registry.ts",
  "src/lib/notifications/next/routes.ts",
  "src/lib/notifications/.shared-version",
  "src/app/api/platform-notifications/[...path]/route.ts",
  "tests/unit/notifications.test.ts",
];

/**
 * The type list and its test. A Lab with internal member events has both and
 * registers the list at start. A Lab with none deletes both and the
 * registration, and must not send either (the door refuses unregistered types).
 */
export const NOTIFICATION_TYPES_FILE = "src/lib/notification-types.ts";
export const NOTIFICATION_TYPES_TEST = "tests/unit/notification-types.test.ts";

const DIRECT_CHANNELS = [
  [/\bntfy\b/i, "ntfy is the operator channel; a member is notified through the shared notify() (docs/FRAME.md 9.7)"],
  [
    /from\s+["']web-push["']|require\(\s*["']web-push["']\)/,
    "web-push: browser push is the platform's channel; a member is notified through the shared notify()",
  ],
  [
    /\bserviceWorker\b|\bPushManager\b|\bpushManager\b|\bPushSubscription\b/,
    "service worker or browser push subscription: they live on the Suite origin only (docs/FRAME.md 9.7)",
  ],
  [
    // The preference store under /api/v1/notify/preferences sends nothing (a
    // Lab may import a person's opt-outs there); every other path is the door.
    /\/api\/v1\/notify\b(?!\/preferences(?![\w-]))/,
    "own call of the notification door: use notify() from @/lib/notifications/core, it never throws and knows the answer",
  ],
];

/** A prisma model that looks like an own notification, inbox or push table. */
const OWN_TABLE = /Notif(?:y|ication)|PushSubscription|WebPush/i;

/**
 * Retired notification tables (docs/FRAME.md 9.7). A Lab that moved to the
 * shared notify() may keep its old table ONLY so the tenant export and the
 * deletion plans still cover the old customer rows until their retention
 * ends. It lists the model in the Lab-owned RETIRED_TABLES_FILE as plain data
 * with a reason (a sentence). Block 33 then accepts that one model, while:
 * no code writes to it (create, update, upsert, raw INSERT or UPDATE), the
 * export and the deletion plan both name it, and the list holds only
 * notification tables.
 */
export const RETIRED_TABLES_FILE = "src/lib/retired-tables.ts";
const EXPORT_FILE = "src/server/services/platform-export.ts";
const DELETE_FILE = "src/server/services/platform-delete.ts";

function retiredTables(text, files, fail) {
  const code = withoutComments(text ?? "");
  const out = new Set();
  if (!code.trim()) return out;
  if (/\bimport\b|\brequire\s*\(|=>|\bfunction\b|\$\{/.test(code))
    fail(`${RETIRED_TABLES_FILE}: RETIRED_TABLES is plain data (model and reason), no import or code`);
  for (const m of code.matchAll(/\{\s*model\s*:\s*"(\w+)"\s*,\s*reason\s*:\s*"([^"]*)"\s*,?\s*\}/g)) {
    const [, model, reason] = m;
    if (!OWN_TABLE.test(model)) {
      fail(`${RETIRED_TABLES_FILE}: "${model}" is listed, but the list is only for a notification table that block 33 would refuse`);
      continue;
    }
    if (reason.trim().length < 20 || !/\s/.test(reason.trim()))
      fail(`${RETIRED_TABLES_FILE}: "${model}" needs a reason in one sentence (why the old rows are kept)`);
    const delegate = model[0].toLowerCase() + model.slice(1);
    for (const rel of [EXPORT_FILE, DELETE_FILE]) {
      const file = files.find((f) => f.rel === rel);
      if (!file || !new RegExp(String.raw`\.${delegate}\b`).test(withoutComments(file.text)))
        fail(`${RETIRED_TABLES_FILE}: the retired table "${model}" is not in ${rel}; it is kept only so export and deletion cover the old rows`);
    }
    const write = new RegExp(String.raw`\.${delegate}\s*\.\s*(?:create|createMany|createManyAndReturn|update|updateMany|upsert)\s*\(|\b(?:INSERT\s+INTO|UPDATE)\s+"?${model}"?\b|\[\s*["'\x60]${delegate}["'\x60]\s*\]|=\s*[\w$.]+\.${delegate}\s*(?:[;,)]|$)`, "i");
    for (const { rel, text: t } of files) {
      if (/\.test\.[jt]sx?$/.test(rel)) continue;
      withoutComments(t).split("\n").forEach((line, i) => {
        if (write.test(line)) fail(`${rel}:${i + 1}: writes to the retired table "${model}"; new member events go through notify() (docs/FRAME.md 9.7)`);
      });
    }
    out.add(model);
  }
  return out;
}

/** Blanks block comments and full-line comments, keeping line numbers. */
export function withoutComments(text) {
  const blank = (chunk) => chunk.replace(/[^\n]/g, " ");
  return text
    .replace(/\/\*[\s\S]*?\*\//g, blank)
    .split("\n")
    .map((line) => (/^\s*(\/\/|#)/.test(line) ? "" : line))
    .join("\n");
}

/**
 * @param {object} input
 * @param {(rel: string) => boolean} input.exists
 * @param {(rel: string) => string} input.read
 * @param {{ rel: string, text: string }[]} input.files  code to scan (src, scripts, ops, docker), generated copies and the check's own files already removed
 * @param {string} input.schema   prisma/schema.prisma
 * @param {Record<string, string>} input.deps  package.json dependencies and devDependencies
 * @param {{ name: string, dest: string }[]} input.modules  .beyondles-shared.json modules
 * @param {boolean} input.isTemplateRepo  the public template itself (keeps its example type)
 * @returns {string[]}
 */
export function notificationFindings({ exists, read, files, schema, deps, modules, isTemplateRepo }) {
  const findings = [];
  const fail = (msg) => findings.push(msg);

  for (const rel of NOTIFICATION_REQUIRED_FILES) if (!exists(rel)) fail(`missing mandatory file: ${rel}`);
  if (!modules.some((m) => m.name === "notifications" && m.dest === "src/lib/notifications"))
    fail('.beyondles-shared.json has no module { "name": "notifications", "dest": "src/lib/notifications", "parts": ["core", "next"] }');

  const route = withoutComments(read("src/app/api/platform-notifications/[...path]/route.ts"));
  if (exists("src/app/api/platform-notifications/[...path]/route.ts")) {
    if (!/createNotificationRoutes\s*\(/.test(route))
      fail("src/app/api/platform-notifications/[...path]/route.ts does not use createNotificationRoutes");
    if (/\bsettings\s*:\s*true\b/.test(route))
      fail("src/app/api/platform-notifications/[...path]/route.ts mounts the settings routes: only the Suite has a settings page, the bell links to it");
  }

  const layout = withoutComments(read("src/app/(app)/layout.tsx"));
  if (!/<AppShell\b[^>]*\bnotifications=\{/.test(layout))
    fail("src/app/(app)/layout.tsx does not turn on the shared notification bell: pass notifications={{}} to AppShell");
  if (/\bheaderActions\b[^>]*(Bell|Notification)/i.test(layout))
    fail("src/app/(app)/layout.tsx puts an own bell into headerActions: the shell renders the one bell");

  // The middleware matches public paths by prefix, so the entry may be
  // written with or without its trailing slash, in either quote.
  if (!/(["'])\/api\/platform-notifications\/?\1/.test(withoutComments([read("src/middleware.ts"), read("src/lib/public-paths-rules.ts")].map((t) => t ?? "").join("\n"))))
    fail('src/middleware.ts: "/api/platform-notifications/" is not a public path (the route answers 401 itself; a redirect breaks the bell)');

  const registers = /registerNotificationTypes\s*\(/.test(withoutComments(read("src/instrumentation.ts")));
  const hasTypes = exists(NOTIFICATION_TYPES_FILE);
  if (hasTypes) {
    if (!registers) fail("src/instrumentation.ts does not register the notification types at start (registerNotificationTypes)");
    if (!exists(NOTIFICATION_TYPES_TEST)) fail(`missing mandatory file: ${NOTIFICATION_TYPES_TEST}`);
  } else {
    if (registers) fail(`src/instrumentation.ts registers notification types, but ${NOTIFICATION_TYPES_FILE} does not exist`);
    for (const { rel, text } of files) {
      if (/\bnotify\s*\(\s*\{/.test(withoutComments(text)) && /@\/lib\/notifications\/core/.test(text))
        fail(`${rel} sends a notification, but ${NOTIFICATION_TYPES_FILE} does not exist: the door refuses a type that is not registered`);
    }
  }

  for (const { rel, text } of files) {
    withoutComments(text)
      .split("\n")
      .forEach((line, i) => {
        for (const [pattern, what] of DIRECT_CHANNELS) {
          if (pattern.test(line)) fail(`${rel}:${i + 1}: ${what}`);
        }
      });
  }
  if (deps["web-push"]) fail('package.json depends on web-push: browser push is the platform\'s channel (docs/FRAME.md 9.7)');

  const retired = retiredTables(read(RETIRED_TABLES_FILE), files, fail);
  let current = "";
  schema.split("\n").forEach((line, i) => {
    const model = /^\s*model\s+(\w+)/.exec(line);
    if (model) current = model[1];
    const map = /@@map\(\s*"([^"]+)"/.exec(line);
    const name = model?.[1] ?? map?.[1];
    if (name && OWN_TABLE.test(name) && !retired.has(current))
      fail(`prisma/schema.prisma:${i + 1}: "${name}" looks like an own notification table: members are notified through the shared notify() and see the bell of the frame (docs/FRAME.md 9.7)`);
  });

  if (!isTemplateRepo && hasTypes && /\bkey:\s*"example"/.test(withoutComments(read(NOTIFICATION_TYPES_FILE))))
    fail('src/lib/notification-types.ts still carries the template group "example": replace it with your own types, or delete the registration if the Lab has no internal member event (docs/FRAME.md 9.7)');

  return findings;
}
