import { describe, expect, it } from "vitest";

import {
  NOTIFICATION_REQUIRED_FILES,
  NOTIFICATION_TYPES_FILE,
  NOTIFICATION_TYPES_TEST,
  notificationFindings,
  withoutComments,
} from "../../scripts/support/notifications.mjs";

/**
 * Block 33 of check-frame (docs/FRAME.md 9.7): a Lab notifies its members only
 * through the shared notify(). These cases hold the rule in both directions:
 * the clean template passes, every direct channel and every own notification
 * table fails.
 */

const GOOD: Record<string, string> = {
  "src/app/api/platform-notifications/[...path]/route.ts":
    'export const { GET } = createNotificationRoutes({ getToken: async () => (await getAuthToken()) ?? null });',
  "src/app/(app)/layout.tsx": "<AppShell locale={l} notifications={{}}>{children}</AppShell>",
  "src/middleware.ts": 'const PUBLIC_PATHS = ["/api/platform-notifications/"];',
  "src/instrumentation.ts": "void registerNotificationTypes(NOTIFICATION_TYPES);",
  "src/lib/notification-types.ts": 'groups: [{ key: "bookings" }]',
};

function run(
  overrides: {
    files?: { rel: string; text: string }[];
    schema?: string;
    deps?: Record<string, string>;
    read?: Record<string, string>;
    missing?: string[];
    modules?: { name: string; dest: string }[];
    isTemplateRepo?: boolean;
  } = {},
): string[] {
  const read = { ...GOOD, ...overrides.read };
  return notificationFindings({
    exists: (rel) => !(overrides.missing ?? []).includes(rel),
    read: (rel) => read[rel] ?? "",
    files: overrides.files ?? [],
    schema: overrides.schema ?? "model Note {\n  id String @id\n}\n",
    deps: overrides.deps ?? {},
    modules: overrides.modules ?? [{ name: "notifications", dest: "src/lib/notifications" }],
    isTemplateRepo: overrides.isTemplateRepo ?? false,
  });
}
const code = (text: string) => run({ files: [{ rel: "src/server/services/x.ts", text }] });

describe("notification rules (check-frame block 33)", () => {
  it("passes a Lab that is wired the way the template is", () => {
    expect(run()).toEqual([]);
  });

  it("fails each missing mandatory file by name", () => {
    for (const rel of NOTIFICATION_REQUIRED_FILES) {
      expect(run({ missing: [rel] })).toEqual([`missing mandatory file: ${rel}`]);
    }
  });

  it("holds the type list, its test and the registration together", () => {
    expect(run({ missing: [NOTIFICATION_TYPES_TEST] })).toEqual([`missing mandatory file: ${NOTIFICATION_TYPES_TEST}`]);
    // A Lab with no internal member event deletes list, test and registration: that passes.
    const none = { missing: [NOTIFICATION_TYPES_FILE, NOTIFICATION_TYPES_TEST], read: { "src/instrumentation.ts": "void registerInBackground();" } };
    expect(run(none)).toEqual([]);
    // ... but a registration without the list is a build error waiting to happen,
    expect(run({ missing: [NOTIFICATION_TYPES_FILE] })[0]).toContain("does not exist");
    // ... and a send without the list would be refused by the door.
    const send = { rel: "src/server/services/x.ts", text: 'import { notify } from "@/lib/notifications/core";\nawait notify({ type: "x.y.z" });' };
    expect(run({ ...none, files: [send] })[0]).toContain("sends a notification");
  });

  it("fails a manifest without the notifications module", () => {
    expect(run({ modules: [] })[0]).toContain('no module { "name": "notifications"');
  });

  it("fails a layout that does not turn on the shell's bell", () => {
    const out = run({ read: { "src/app/(app)/layout.tsx": "<AppShell locale={l}>{children}</AppShell>" } });
    expect(out).toHaveLength(1);
    expect(out[0]).toContain("notifications={{}}");
  });

  it("fails a middleware that redirects the bell route to the login", () => {
    expect(run({ read: { "src/middleware.ts": 'const PUBLIC_PATHS = ["/api/health"];' } })[0]).toContain("public path");
  });

  it("fails a Lab that never registers its types", () => {
    expect(run({ read: { "src/instrumentation.ts": "void registerInBackground();" } })[0]).toContain("registerNotificationTypes");
  });

  it("fails settings routes in a Lab (the Suite has the settings page)", () => {
    const route = "createNotificationRoutes({ settings: true, getToken })";
    expect(run({ read: { "src/app/api/platform-notifications/[...path]/route.ts": route } })[0]).toContain("settings routes");
  });

  it("fails ntfy, web-push, a service worker and an own call of the door, with file and line", () => {
    expect(code('const url = "https://ntfy.sh/topic";')[0]).toContain("src/server/services/x.ts:1");
    expect(code('import webpush from "web-push";')[0]).toContain("web-push");
    expect(code("navigator.serviceWorker.register('/sw.js');")[0]).toContain("Suite origin");
    expect(code("await registration.pushManager.subscribe({});")[0]).toContain("Suite origin");
    expect(code('await fetch(`${base}/api/v1/notify`, { method: "POST" });')[0]).toContain("notify()");
  });

  it("lets a Lab import a person's notification preferences (that call sends nothing)", () => {
    expect(code('await fetch(`${base}/api/v1/notify/preferences/import`, { method: "POST" });')).toEqual([]);
    expect(code('const url = "/api/v1/notify/preferences";')).toEqual([]);
  });

  it("still fails every other spelling of the send door", () => {
    expect(code('await fetch(`${base}/api/v1/notify?x=1`, { method: "POST" });')[0]).toContain("notify()");
    expect(code('await fetch(base + "/api/v1/notify/", { method: "POST" });')[0]).toContain("notify()");
    expect(code('await fetch(`${base}/api/v1/notify/batch`, { method: "POST" });')[0]).toContain("notify()");
    expect(code('await fetch(`${base}/api/v1/notify/preferencesX`, { method: "POST" });')[0]).toContain("notify()");
  });

  it("lets a comment name the rule", () => {
    expect(code("// never ntfy, never web-push: use notify()\n/* serviceWorker lives in the Suite */\nexport {};")).toEqual([]);
  });

  it("fails the web-push package", () => {
    expect(run({ deps: { "web-push": "^3.6.7" } })[0]).toContain("web-push");
  });

  it("fails an own notification, inbox or push-subscription table", () => {
    for (const model of ["Notification", "UserNotificationSetting", "NotifyOutbox", "PushSubscription", "WebPushKey"]) {
      const out = run({ schema: `model ${model} {\n  id String @id\n}\n` });
      expect(out, model).toHaveLength(1);
      expect(out[0]).toContain("prisma/schema.prisma:1");
    }
    expect(run({ schema: 'model Thing {\n  id String @id\n  @@map("notifications")\n}\n' })[0]).toContain("schema.prisma:3");
  });

  it("allows tables that only sound alike (an object of the product)", () => {
    expect(run({ schema: "model Campbell {\n id String @id\n}\nmodel InboxMessage {\n id String @id\n}\n" })).toEqual([]);
  });

  it("fails the template's example group in a real Lab, but not in the template", () => {
    const example = { "src/lib/notification-types.ts": 'groups: [{ key: "example", labels: {} }]' };
    expect(run({ read: example })[0]).toContain('group "example"');
    expect(run({ read: example, isTemplateRepo: true })).toEqual([]);
  });

  it("blanks comments and keeps line numbers", () => {
    expect(withoutComments("a\n/* b\nc */\n// d\ne")).toBe("a\n    \n    \n\ne");
  });
});

describe("block 33: a retired notification table kept for export and deletion", () => {
  const schema = "model Note {\n  id String @id\n}\nmodel Notification {\n  id String @id\n}\n";
  const retired = 'export const RETIRED_TABLES = [\n  { model: "Notification", reason: "Old member notifications, kept until their retention ends so export and deletion cover them." },\n];\n';
  const exportAndDelete = [
    { rel: "src/server/services/platform-export.ts", text: "const rows = await db.notification.findMany({ where: { organisationId } });" },
    { rel: "src/server/services/platform-delete.ts", text: "await tx.notification.deleteMany({ where: { organisationId } });" },
  ];
  it("passes a listed table with a reason that export and deletion cover and no code writes to", () => {
    expect(run({ schema, read: { "src/lib/retired-tables.ts": retired }, files: exportAndDelete })).toEqual([]);
  });
  it("without the list the table still fails", () => {
    expect(run({ schema, files: exportAndDelete }).join("\n")).toMatch(/"Notification" looks like an own notification table/);
  });
  it("still fails when code writes to it", () => {
    for (const write of [
      "await prisma.notification.create({ data });",
      "await tx.notification.upsert({ where, create, update });",
      "await db.notification.updateMany({ where, data });",
      "const n = prisma.notification;\nawait n.create({ data });",
      "await prisma[\"notification\"].create({ data });",
      'await prisma.$executeRaw`INSERT INTO "Notification" (id) VALUES (${id})`;',
    ]) {
      const out = run({ schema, read: { "src/lib/retired-tables.ts": retired }, files: [...exportAndDelete, { rel: "src/server/services/x.ts", text: write }] });
      expect(out.join("\n"), write).toMatch(/writes to the retired table/);
    }
  });
  it("still fails without a reason, outside export or deletion, or with code in the list", () => {
    const noReason = 'export const RETIRED_TABLES = [{ model: "Notification", reason: "old" }];';
    expect(run({ schema, read: { "src/lib/retired-tables.ts": noReason }, files: exportAndDelete }).join("\n")).toMatch(/reason/);
    expect(run({ schema, read: { "src/lib/retired-tables.ts": retired }, files: [exportAndDelete[0]] }).join("\n")).toMatch(/platform-delete\.ts/);
    const withImport = 'import { x } from "./y";\n' + retired;
    expect(run({ schema, read: { "src/lib/retired-tables.ts": withImport }, files: exportAndDelete }).join("\n")).toMatch(/plain data/);
  });
  it("a listed name that is not a notification table changes nothing", () => {
    const other = 'export const RETIRED_TABLES = [{ model: "Note", reason: "Old notes, kept so export and deletion still cover the rows." }];';
    expect(run({ read: { "src/lib/retired-tables.ts": other } }).join("\n")).toMatch(/only for a notification table/);
  });
});
