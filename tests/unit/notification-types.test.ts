import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { LAB_KEY } from "@/lib/lab";
import { NOTIFICATION_TYPES, NOTIFY_TYPE } from "@/lib/notification-types";
import { accessNoticeDefinitions } from "@/lib/platform-client/core/access-list";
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

/** Removes comments (a `//` inside a URL like `https://` stays). */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

/** Index just after the closing quote of the string that starts at `start`. */
function skipString(text: string, start: number): number {
  const quote = text[start];
  let i = start + 1;
  while (i < text.length && text[i] !== quote) i += text[i] === "\\" ? 2 : 1;
  return i + 1;
}

/**
 * The type of every `notify(...)` call in `text`, read from the call's OWN argument: the `type:`
 * property of the object literal, at its top level (a `type:` in a nested object does not count).
 * A call whose type cannot be read this way (`notify(input)`, `type,` shorthand, `type: someVariable`,
 * a template literal) yields `UNREADABLE: ...`, which is never a registered type, so the test below
 * fails instead of letting a send escape the check.
 */
export function sentTypesOf(text: string): string[] {
  const keys: string[] = [];
  for (const call of text.matchAll(/(?<![\w$])notify\(/g)) {
    const open = call.index + call[0].length;
    let i = open;
    while (/\s/.test(text[i] ?? "")) i++;
    if (text[i] !== "{") {
      keys.push(`UNREADABLE: notify(${text.slice(open, open + 40).trim()}...) is not an object literal`);
      continue;
    }
    let depth = 0;
    let found: string | undefined;
    for (; i < text.length; ) {
      const char = text[i];
      if (char === '"' || char === "'" || char === "`") {
        i = skipString(text, i);
        continue;
      }
      if (char === "{" || char === "(" || char === "[") depth++;
      else if (char === "}" || char === ")" || char === "]") {
        depth--;
        if (depth === 0) break;
      } else if (depth === 1 && found === undefined && /[\s,{]/.test(text[i - 1] ?? "") && text.startsWith("type", i)) {
        const rest = text.slice(i + 4);
        const property = /^\s*:\s*(?:NOTIFY_TYPE\.(\w+)\b|(["'])([^"'`\\]+)\2)\s*(?=[,}])/.exec(rest);
        if (property) {
          found = property[1] ? ((NOTIFY_TYPE as Record<string, string>)[property[1]] ?? `NOTIFY_TYPE.${property[1]}`) : property[3];
        } else if (/^\s*[:,}]/.test(rest)) {
          found = `UNREADABLE: type in ${text.slice(call.index, call.index + 60).trim()}... is not NOTIFY_TYPE.x or a string literal`;
        }
      }
      i++;
    }
    keys.push(found ?? `UNREADABLE: no type in ${text.slice(call.index, call.index + 60).trim()}...`);
  }
  return keys;
}

/** The type keys sent by `notify({ ... type: X ... })` anywhere in src (generated copies excluded). */
function sentTypes(): string[] {
  const generated = path.join(root, "src", "lib", "notifications") + path.sep;
  const keys: string[] = [];
  for (const file of walk(path.join(root, "src"))) {
    if (!/\.(ts|tsx)$/.test(file) || file.startsWith(generated)) continue;
    if (file.endsWith(`${path.sep}notification-types.ts`)) continue;
    const text = stripComments(readFileSync(file, "utf8"));
    if (!/@\/lib\/notifications\/core/.test(text)) continue;
    keys.push(...sentTypesOf(text));
  }
  return keys;
}

describe("the reader of notify() calls", () => {
  const real = NOTIFY_TYPE.exampleSample;

  it("reads the type of each call from its own argument, not from a later call", () => {
    const text = `notify({ type: "mylab.foo.bar", to: 1 }); notify({ type: NOTIFY_TYPE.exampleSample, to: 2 });`;
    expect(sentTypesOf(text)).toEqual(["mylab.foo.bar", real]);
  });

  it("takes whichever form comes first and ignores a type in a nested object", () => {
    expect(sentTypesOf(`notify({ texts: { type: "nested.not.this" }, type: NOTIFY_TYPE.exampleSample })`)).toEqual([real]);
    expect(sentTypesOf(`notify({\n  recipient: { kind: "user" },\n  type: 'a.b.c',\n  link: "/x?type: NOTIFY_TYPE.exampleSample",\n})`)).toEqual(["a.b.c"]);
  });

  it("reports a call it cannot read instead of skipping it", () => {
    for (const text of [
      `notify(input)`,
      `notify({ ...input })`,
      `notify({ type, to: 1 })`,
      `notify({ type: kind, to: 1 })`,
      "notify({ type: `${LAB_KEY}.a.b`, to: 1 })",
      `notify({ type: NOTIFY_TYPE.exampleSample, to: 1 }); notify(prebuilt);`,
    ]) {
      expect(sentTypesOf(text).some((key) => key.startsWith("UNREADABLE")), text).toBe(true);
    }
  });

  it("does not take other functions that end in notify", () => {
    expect(sentTypesOf(`renotify({ type: "a.b.c" }); obj.notify({ type: "x.y.z" })`)).toEqual(["x.y.z"]);
  });
});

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
  /** Sent by the shared outbox loop, never by a notify() call of the Lab. */
  const access = accessNoticeDefinitions(LAB_KEY);

  it("sends only registered types (a send with another type is refused by the door)", () => {
    for (const key of sentTypes()) expect(registered, `type ${key} is not in src/lib/notification-types.ts`).toContain(key);
  });

  it("registers no type that nothing sends, except the template's example", () => {
    const sent = new Set(sentTypes());
    for (const type of NOTIFICATION_TYPES.types) {
      if (type.group === exampleGroup || type.group === access.group.key) continue;
      expect(sent, `type ${type.key} is registered but no notify() call sends it`).toContain(type.key);
    }
  });

  it("registers the types of the access lists exactly as the shared package sends them", () => {
    expect(access.types).toHaveLength(9);
    expect(NOTIFICATION_TYPES.types.filter((type) => type.group === access.group.key)).toEqual(access.types);
    expect(NOTIFICATION_TYPES.groups).toContainEqual(access.group);
  });

  it("has no own call of the door and no own mail or push for members", () => {
    const own = walk(path.join(root, "src"))
      .filter((file) => /\.(ts|tsx)$/.test(file))
      .filter((file) => !file.startsWith(path.join(root, "src", "lib", "notifications") + path.sep))
      // Synced from beyondles-shared: the access lists send their own requests through the same door.
      .filter((file) => !file.startsWith(path.join(root, "src", "lib", "platform-client") + path.sep))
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
