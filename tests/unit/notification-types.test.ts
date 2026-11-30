import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { LAB_KEY } from "@/lib/lab";
import { NOTIFICATION_TYPES, NOTIFY_TYPE } from "@/lib/notification-types";
import { notifyDefinitionHash, registerNotificationTypes } from "@/lib/notifications/core";

/**
 * The notification types of this Lab (Dev #474, docs/FRAME.md 9.7): declared in
 * ONE file, registered at start, sent through the shared `notify()`. A Lab
 * without any internal member event deletes this test together with
 * `src/lib/notification-types.ts`; the bell tests in notifications.test.ts stay.
 */

const root = path.resolve(__dirname, "..", "..");
function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

/** The type keys sent by `notify({ ... type: X ... })` anywhere in src (generated copies excluded). */
function sentTypes(): string[] {
  const generated = path.join(root, "src", "lib", "notifications") + path.sep;
  const keys: string[] = [];
  for (const file of walk(path.join(root, "src"))) {
    if (!/\.(ts|tsx)$/.test(file) || file.startsWith(generated)) continue;
    if (file.endsWith(`${path.sep}notification-types.ts`)) continue;
    const text = readFileSync(file, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/.*$/gm, "$1");
    if (!/@\/lib\/notifications\/core/.test(text)) continue;
    for (const call of text.matchAll(/\bnotify\(\s*\{/g)) {
      const rest = text.slice(call.index);
      const literal = /\btype:\s*["'`]([^"'`]+)["'`]/.exec(rest);
      const named = /\btype:\s*NOTIFY_TYPE\.(\w+)/.exec(rest);
      if (named) keys.push((NOTIFY_TYPE as Record<string, string>)[named[1]] ?? `NOTIFY_TYPE.${named[1]}`);
      else if (literal) keys.push(literal[1]);
    }
  }
  return keys;
}

describe("the type declaration", () => {
  const { definitionVersion, definitionHash, groups, types } = NOTIFICATION_TYPES;

  it("carries the hash of its own content (raise the version, then run npm run notifications:hash)", () => {
    expect(Number.isInteger(definitionVersion) && definitionVersion >= 1).toBe(true);
    expect(definitionHash).toBe(notifyDefinitionHash({ definitionVersion, groups, types }));
  });

  it("names every type <lab>.<area>.<name> with a declared group, unique", () => {
    const keys = types.map((type) => type.key);
    expect(new Set(keys).size).toBe(keys.length);
    const groupKeys = groups.map((group) => group.key);
    expect(new Set(groupKeys).size).toBe(groupKeys.length);
    for (const type of types) {
      expect(type.key).toMatch(new RegExp(`^${LAB_KEY}\\.[a-z0-9_-]+\\.[a-z0-9_-]+$`));
      expect(groupKeys).toContain(type.group);
    }
  });

  it("has English and German texts of the allowed length, one line, no dash as punctuation", () => {
    const lines = (value: string, max: number) => {
      expect(value.length).toBeGreaterThan(0);
      expect(value.length).toBeLessThanOrEqual(max);
      expect(value).not.toMatch(/[\r\n]/);
      expect(value).not.toMatch(/ [–—-] |→|->/);
    };
    for (const group of groups) for (const locale of ["en", "de"] as const) lines(group.labels[locale], 60);
    for (const type of types) {
      for (const locale of ["en", "de"] as const) {
        lines(type.labels[locale], 80);
        lines(type.descriptions[locale], 240);
      }
    }
  });

  it("starts every type bell only: no e-mail, no browser push (the door allows e-mail by its own list)", () => {
    for (const type of types) expect(type.defaultChannels).toEqual({ email: false, webpush: false });
  });
});

describe("what the Lab sends", () => {
  const registered = new Set(NOTIFICATION_TYPES.types.map((type) => type.key));
  const exampleGroup = "example";

  it("sends only registered types (a send with another type is refused by the door)", () => {
    for (const key of sentTypes()) expect(registered, `type ${key} is not in src/lib/notification-types.ts`).toContain(key);
  });

  it("registers no type that nothing sends, except the template's example", () => {
    const sent = new Set(sentTypes());
    for (const type of NOTIFICATION_TYPES.types) {
      if (type.group === exampleGroup) continue;
      expect(sent, `type ${type.key} is registered but no notify() call sends it`).toContain(type.key);
    }
  });

  it("has no own call of the door and no own mail or push for members", () => {
    const own = walk(path.join(root, "src"))
      .filter((file) => /\.(ts|tsx)$/.test(file))
      .filter((file) => !file.startsWith(path.join(root, "src", "lib", "notifications") + path.sep))
      .filter((file) => /\/api\/v1\/notify\b/.test(readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1")));
    expect(own.map((file) => path.relative(root, file))).toEqual([]);
  });
});


describe("the wiring of the type registration", () => {
  it("registers the types at start, in the web process", () => {
    const instrumentation = readFileSync(path.join(root, "src", "instrumentation.ts"), "utf8");
    expect(instrumentation).toMatch(/registerNotificationTypes\(NOTIFICATION_TYPES\)/);
    expect(instrumentation).toMatch(/NEXT_RUNTIME !== "nodejs"/);
    // Inside a literal `=== "nodejs"` block, or the Edge compile fails on node:crypto.
    expect(instrumentation).toMatch(/NEXT_RUNTIME === "nodejs"\) \{[\s\S]*?registerNotificationTypes\(NOTIFICATION_TYPES\)/);
  });
});

describe("registration at start", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("sends the whole list to the door once, with the committed hash", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ success: true, data: { product: LAB_KEY, definitionVersion: 1, created: 1, updated: 0, unchanged: 0, retired: 0, revived: 0 } }), { status: 200, headers: { "Content-Type": "application/json" } }));
    const result = await registerNotificationTypes(NOTIFICATION_TYPES, {
      config: { platformUrl: "https://api-staging.test", apiKey: "test-key-not-real" },
      fetchImpl: fetchMock as unknown as typeof fetch,
      retry: false,
      log: () => undefined,
    });
    expect(result.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, { method: string; body: string }];
    expect(url).toBe("https://api-staging.test/api/v1/notify/types");
    expect(init.method).toBe("PUT");
    const body = JSON.parse(init.body);
    expect(body.definitionVersion).toBe(NOTIFICATION_TYPES.definitionVersion);
    expect(body.types.map((type: { key: string }) => type.key)).toEqual(NOTIFICATION_TYPES.types.map((type) => type.key));
  });

  it("does nothing and does not throw without a platform door", async () => {
    vi.stubEnv("PLATFORM_API_URL", "");
    vi.stubEnv("PLATFORM_API_KEY", "");
    const logged: string[] = [];
    const result = await registerNotificationTypes(NOTIFICATION_TYPES, { retry: false, log: (line) => logged.push(line) });
    expect(result.ok).toBe(false);
  });
});
