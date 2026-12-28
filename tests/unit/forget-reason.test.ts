import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FORGET_REASONS, type ForgetReason } from "@/lib/brain-client";
import {
  forgetDeletedObjects,
  forgetMemory,
  forgetMemoryMany,
  resetBrainClientForTests,
  type ForgetWhy,
} from "@/lib/platform/memory";

/**
 * Every forget names why, and only a 200 that leaves nothing behind counts as
 * "forgotten" (contract 1.5 of The Brain; Dev #453, 24z.23 and 24z.28 h). The
 * network is a fake `fetch`; the client and the token helper are the real ones.
 */

const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PERSON = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ENV = {
  BRAIN_API_URL: "https://brain-api.test",
  PLATFORM_API_URL: "https://platform.test",
  PLATFORM_API_KEY: "lab-service-key",
  ON_BEHALF_ISSUER: "beyondles-platform:staging",
};

type Answer = { status: number; body: unknown };
const said = (data: Record<string, unknown>): Answer => ({ status: 200, body: { success: true, data } });
const no = (status: number, code?: string): Answer => ({
  status,
  body: code === undefined ? "nothing" : { success: false, error: { code, message: code } },
});

function network(forget: (body: Record<string, unknown>) => Answer = () => said({ deleted: 1 })) {
  const bodies: Record<string, unknown>[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/api/on-behalf/token"))
        return Response.json({
          success: true,
          data: { token: "obo", expiresAt: new Date(Date.now() + 300_000).toISOString() },
        });
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      const answer = forget(body);
      return new Response(JSON.stringify(answer.body), {
        status: answer.status,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  return bodies;
}

beforeEach(() => {
  resetBrainClientForTests();
  for (const [name, value] of Object.entries(ENV)) vi.stubEnv(name, value);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const why = (reason: ForgetReason): ForgetWhy =>
  reason === "owner_deleted" ? { reason, decidedByUserId: PERSON } : { reason };

describe("each forget sends its reason", () => {
  it.each(FORGET_REASONS)("%s, by reference and by prefix", async (reason) => {
    const bodies = network();
    await forgetMemory(ORG, { sourceRef: "note:1" }, why(reason));
    await forgetMemory(ORG, { sourceRefPrefix: "note:" }, why(reason));
    expect(bodies.map((body) => body.reason)).toEqual([reason, reason]);
  });

  it("for many objects and for what a Lab deletes itself", async () => {
    const bodies = network();
    await forgetMemoryMany(ORG, ["note:1", "note:2"], { reason: "person_request" });
    await forgetDeletedObjects(ORG, ["note:3"], { reason: "source_forbids" });
    expect(bodies.map(({ sourceRef, reason }) => `${sourceRef} ${reason}`).sort()).toEqual([
      "note:1 person_request",
      "note:2 person_request",
      "note:3 source_forbids",
    ]);
  });

  it("owner_deleted sends who decided, the others send no person", async () => {
    const bodies = network();
    await forgetMemory(ORG, { sourceRef: "note:1" }, { reason: "owner_deleted", decidedByUserId: PERSON });
    await forgetMemory(ORG, { sourceRef: "note:1" }, { reason: "leaver_private" });
    expect(bodies[0].decidedByUserId).toBe(PERSON);
    expect(bodies[1]).not.toHaveProperty("decidedByUserId");
  });

  it("a call without a word sends nothing and is not forgotten", async () => {
    const bodies = network();
    const outcome = await forgetMemory(ORG, { sourceRef: "note:1" }, undefined as unknown as ForgetWhy);
    expect(outcome).toMatchObject({ status: "failed", code: "VALIDATION" });
    expect(bodies).toEqual([]);
  });
});

describe("only what is gone is forgotten", () => {
  const forget = (reason: ForgetReason = "source_forbids") =>
    forgetMemory(ORG, { sourceRef: "note:1" }, why(reason));

  it.each(FORGET_REASONS)("kept is never 'forgotten' (%s)", async (reason) => {
    network(() => said({ deleted: 1, kept: 1 }));
    expect(await forget(reason)).toMatchObject({ status: "failed", code: "KEPT" });
  });

  it.each([
    ["KEPT_NO_OCCASION", "KEPT"],
    ["NOT_ALLOWED_TO_DELETE", "KEPT"],
    ["A_WARNING_OF_LATER", "KEPT"],
    ["WAITING_FOR_PLATFORM", "WAITING_FOR_PLATFORM"],
  ])("the warning %s is %s", async (warning, code) => {
    network(() => said({ deleted: 0, warnings: [warning] }));
    expect(await forget()).toMatchObject({ status: "failed", code });
  });

  it("an answer that finished after the switch is done", async () => {
    network(() => said({ deleted: 2, kept: 0, warnings: ["finished_after_switch"] }));
    expect(await forget()).toEqual({ status: "forgotten", deleted: 2 });
  });

  it("an old store that answers only { deleted } gives the same outcome", async () => {
    network(() => said({ deleted: 2 }));
    expect(await forget()).toEqual({ status: "forgotten", deleted: 2 });
  });

  it("one kept entry does not stop the others", async () => {
    const bodies = network(({ sourceRef }) => said({ deleted: 1, kept: sourceRef === "note:0" ? 1 : 0 }));
    const refs = Array.from({ length: 20 }, (_, at) => `note:${at}`);
    const outcome = await forgetMemoryMany(ORG, refs, { reason: "leaver_private" });
    expect(bodies).toHaveLength(20);
    expect(outcome.failed).toEqual([{ sourceRef: "note:0", code: "KEPT" }]);
    expect(outcome.deleted).toBe(19);
  });

  it.each([
    [404, undefined],
    [404, "NOT_FOUND"],
    [409, "ONE_STORE_REQUIRED"],
    [409, "MOVED_TO_ONE_STORE"],
    [409, "NO_BRAIN"],
    [409, undefined],
  ])("no 404 and no 409 is ever 'forgotten' (%s %s)", async (status, code) => {
    network(() => no(status, code));
    expect((await forget()).status).toBe("failed");
  });

  it("a suspended organisation is held: not done, and not reported as refused for good", async () => {
    network(() => no(403, "ORGANISATION_SUSPENDED"));
    expect(await forget()).toMatchObject({ status: "failed", code: "FORBIDDEN" });
  });

  it("any other 403 stays refused", async () => {
    network(() => no(403, "NOT_ALLOWED_FOR_CALLER"));
    expect(await forget()).toMatchObject({ status: "refused", code: "FORBIDDEN" });
  });
});

/** The text between the bracket at `open` and the one that closes it. */
function argumentsAt(text: string, open: number): string {
  let depth = 0;
  for (let at = open; at < text.length; at += 1) {
    if (text[at] === "(") depth += 1;
    else if (text[at] === ")" && (depth -= 1) === 0) return text.slice(open + 1, at);
  }
  return text.slice(open + 1);
}

describe("no code of the frame forgets without a reason", () => {
  const src = path.resolve(__dirname, "../../src");
  /** The shared client is generated and checks the word itself. */
  const files = readdirSync(src, { recursive: true, encoding: "utf8" })
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => /\.tsx?$/.test(file) && !file.startsWith("lib/brain-client/"));
  const calls = files.flatMap((file) => {
    const source = readFileSync(path.join(src, file), "utf8");
    // A token cache has a `forget` of its own; only who knows The Brain is asked about `.forget`.
    const knowsTheBrain = /@\/lib\/(brain-client|platform\/memory)\b/.test(source) || file === "lib/platform/memory.ts";
    const text = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    return [...text.matchAll(/(?<!function )(?:(?<![\w$])(forgetMemory|forgetMemoryMany|forgetDeletedObjects)|(\.forget))\(/g)]
      .filter((match) => match[2] === undefined || knowsTheBrain)
      .map((match) => ({ file, call: match[1] ?? match[2], args: argumentsAt(text, match.index + match[0].length - 1) }));
  });

  it("finds the calls it is about", () => {
    expect([...new Set(calls.map(({ file }) => file))].sort()).toEqual(
      expect.arrayContaining([
        "lib/access/brain-follow.ts",
        "lib/platform/memory.ts",
        "server/services/platform-delete-member.ts",
        "server/services/platform-delete.ts",
      ]),
    );
  });

  it("each of them says why", () => {
    expect(calls.filter(({ args }) => !/\breason\b|\bwhy\b/.test(args))).toEqual([]);
  });
});
