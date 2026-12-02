import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { labBlocks } from "../../scripts/check-frame.mjs";
import { createContext, runBlocks } from "../../scripts/support/driver.mjs";
import {
  ALLOWED_EDITS,
  frameIntegrityFindings,
  loadFrameManifest,
  normaliseText,
  sha256,
  withoutNotificationRegistration,
} from "../../scripts/support/frame-manifest.mjs";
import { MANDATORY_FILES } from "../../scripts/support/mandatory-files.mjs";
import { cleanLabs, ctxOf, repoRoot } from "../fixtures/check-frame/lab";

/**
 * The three features that joined the frame check with the develop merge of
 * card 496: the key areas (block 32), the notification door (block 33) and
 * the session cookie names per environment (block 28). Plus what they need
 * from blocks 1, 5e and 18. One passing and one failing fixture per rule.
 */

afterEach(cleanLabs);

function block(
  id: string,
  ctx: ReturnType<typeof ctxOf>,
  manifest: object | null = null,
) {
  const [result] = runBlocks(
    ctx,
    labBlocks(manifest).filter((b: { id: string }) => b.id === id),
  );
  return result;
}

const template = () =>
  createContext(repoRoot, { template: true, release: false });

describe("block 32: key areas and the function catalogue", () => {
  it("passes the template", () => {
    const result = block("32", template());
    expect(result.status).toBe("ok");
  });

  it("fails a Lab without its areas file, route and publisher (never skips)", () => {
    const result = block(
      "32",
      ctxOf({
        "src/server/functions.manifest.ts":
          'export const FUNCTIONS = { listNotes: { area: "notes" } };\n',
        "src/lib/scopes.ts": "export const LAB_SCOPES = [];\n",
        "src/instrumentation.ts": "export async function register() {}\n",
      }),
    );
    expect(result.status).toBe("fail");
    expect(result.findings.join("\n")).toMatch(/missing src\/lib\/areas\.ts/);
    expect(result.findings.join("\n")).toMatch(
      /missing src\/app\/api\/v1\/functions\.json\/route\.ts/,
    );
  });
});

describe("block 33: notifications only through the notification door", () => {
  it("passes the template, with the generated module left to block 5e", () => {
    expect(block("33", template()).status).toBe("ok");
  });

  it("fails an own push and an own call of the door in the Lab's code", () => {
    const result = block(
      "33",
      ctxOf({
        "package.json": JSON.stringify({ dependencies: { "web-push": "1" } }),
        "src/server/alerts.ts":
          'await fetch(`${base}/api/v1/notify`, { method: "POST" });\n',
        "ops/notify.sh": "curl -d hi https://ntfy.sh/topic\n",
      }),
    );
    const text = result.findings.join("\n");
    expect(result.status).toBe("fail");
    expect(text).toMatch(
      /src\/server\/alerts\.ts:1: own call of the notification door/,
    );
    expect(text).toMatch(/ops\/notify\.sh:1: ntfy is the operator channel/);
    expect(text).toMatch(/package\.json depends on web-push/);
  });
});

describe("block 5e: the notifications module is a known shared module", () => {
  const version = "1.16.2";
  const files = (dest: string) => ({
    ".beyondles-shared.json": JSON.stringify({
      version,
      modules: [{ name: "notifications", dest }],
    }),
    [`${dest}/.shared-version`]: `${version}\n`,
  });

  it("passes it at its fixed destination", () => {
    const findings = block(
      "5e",
      ctxOf(files("src/lib/notifications")),
    ).findings;
    expect(findings.filter((f: string) => /notifications/.test(f))).toEqual([]);
  });

  it("fails it at another destination", () => {
    const findings = block("5e", ctxOf(files("src/lib/notify"))).findings;
    expect(findings.join("\n")).toMatch(
      /declares \{"name":"notifications","dest":"src\/lib\/notify"\}/,
    );
  });
});

describe("block 28: the Suite's session cookies under the names of this environment", () => {
  const helper = {
    "src/lib/session-cookies.ts":
      'export function platformCookieName() { return "x"; }\n',
  };

  it("passes the template (every name comes from src/lib/session-cookies.ts)", () => {
    expect(block("28", template()).status).toBe("ok");
  });

  it("passes the helper, a comment that names the cookie and a unit test that mocks it", () => {
    const result = block(
      "28",
      ctxOf({
        ...helper,
        "src/lib/auth.ts":
          "// The Suite sets `platform-auth-token` on the parent domain.\nconst token = jar.get(platformCookieName());\n",
        "src/lib/auth.test.ts": 'jar.set("platform-auth-token", "t");\n',
      }),
    );
    expect(result.findings).toEqual([]);
  });

  it("fails a Lab that hard-codes the production cookie name where the helper exists", () => {
    const result = block(
      "28",
      ctxOf({
        ...helper,
        "src/middleware.ts":
          'if (request.cookies.get("platform-auth-token")?.value) next();\n',
        "src/lib/suite.ts":
          "headers: { cookie: `platform-auth-token=${token}` },\n",
        "src/lib/hint.ts": "const name = 'platform-session-hint-staging';\n",
      }),
    );
    expect(result.findings.map((f: string) => f.split(": ")[0])).toEqual([
      "src/lib/hint.ts:1",
      "src/lib/suite.ts:1",
      "src/middleware.ts:1",
    ]);
    expect(result.findings[0]).toMatch(
      /Use platformCookieName\(\) or sessionCookies\(\) from src\/lib\/session-cookies\.ts/,
    );
  });

  it("names the template's helper when the Lab has none", () => {
    const result = block(
      "28",
      ctxOf({
        "src/lib/auth.ts": 'const t = jar.get("platform-auth-token");\n',
      }),
    );
    expect(result.findings[0]).toMatch(
      /the template's src\/lib\/session-cookies\.ts \(missing here\)/,
    );
  });
});

describe("block 18: the one allowed edit of src/instrumentation.ts", () => {
  const INSTRUMENTATION = readFileSync(
    path.join(repoRoot, "src", "instrumentation.ts"),
    "utf8",
  );
  const manifest = {
    files: {
      "src/instrumentation.ts": sha256(normaliseText(INSTRUMENTATION)),
    },
    allowedEdits: {
      "src/instrumentation.ts": sha256(
        withoutNotificationRegistration(normaliseText(INSTRUMENTATION)),
      ),
    },
  };
  // The documented edit: the block with its comment lines, and item 5 of the
  // header comment.
  const keptHeaderItem = INSTRUMENTATION.replace(
    /\n  \/\/ Notification types \(item 5\)[\s\S]*?\n  \}\n/,
    "\n",
  );
  const removed = keptHeaderItem.replace(
    /\n \* 5\. The notification types[\s\S]*?(?=\n \*\/)/,
    "",
  );

  it("the template's file still has the block (the fixture removes something real)", () => {
    expect(removed).not.toBe(INSTRUMENTATION);
    expect(removed).not.toMatch(/registerNotificationTypes\(/);
  });

  it("passes a Lab without member events that removed the block and the type list", () => {
    expect(
      frameIntegrityFindings(
        ctxOf({ "src/instrumentation.ts": removed }),
        manifest,
      ),
    ).toEqual([]);
  });

  it("fails the same file while the type list still exists", () => {
    expect(
      frameIntegrityFindings(
        ctxOf({
          "src/instrumentation.ts": removed,
          "src/lib/notification-types.ts":
            "export const NOTIFICATION_TYPES = {};\n",
        }),
        manifest,
      ),
    ).toEqual([
      `frame file differs from the template: src/instrumentation.ts. Take the template's file; a Lab need goes into docs/OFFEN.md, never into the frame file (the one allowed edit: ${ALLOWED_EDITS["src/instrumentation.ts"].what})`,
    ]);
  });

  it("fails a removal that keeps the header item claiming the types are registered", () => {
    expect(keptHeaderItem).not.toBe(removed);
    expect(keptHeaderItem).toMatch(/5\. The notification types/);
    expect(
      frameIntegrityFindings(
        ctxOf({ "src/instrumentation.ts": keptHeaderItem }),
        manifest,
      ),
    ).toHaveLength(1);
  });

  it("leaves no comment about notification types after the removal", () => {
    expect(removed).not.toMatch(/notification/i);
    expect(removed).toMatch(/void registerInBackground\(\)\.then\(/);
  });

  it("fails any other edit next to the removal", () => {
    const other = removed.replace(
      "void registerInBackground().then(",
      "void Promise.resolve().then(",
    );
    expect(
      frameIntegrityFindings(
        ctxOf({ "src/instrumentation.ts": other }),
        manifest,
      ),
    ).toHaveLength(1);
  });

  it("the committed manifest carries the reduced digest", () => {
    expect(loadFrameManifest().allowedEdits["src/instrumentation.ts"]).toBe(
      manifest.allowedEdits["src/instrumentation.ts"],
    );
  });
});

describe("block 1: the files of the three features are mandatory", () => {
  it("lists the areas, the catalogue, the cookie helper and the bell route", () => {
    for (const rel of [
      "src/lib/areas.ts",
      "src/server/function-catalogue.ts",
      "src/lib/platform/function-catalogue.ts",
      "src/app/api/v1/functions.json/route.ts",
      "src/lib/session-cookies.ts",
      "src/app/api/platform-notifications/[...path]/route.ts",
    ])
      expect(MANDATORY_FILES).toContain(rel);
    // A Lab without member events deletes the type list: never mandatory.
    expect(MANDATORY_FILES).not.toContain("src/lib/notification-types.ts");
  });
});
