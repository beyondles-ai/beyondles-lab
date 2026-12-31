import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

/**
 * Card #495, part 2 (owner decision 1 Dec 2026): keys for a person's programs
 * are created in the Beyondles Suite only (`bk_...`, exchanged at the
 * platform). The template keeps its WORKER keys (the example job
 * `expire-notes` needs one) and keeps verifying every key it issued before,
 * but it no longer creates a key that acts as a person. Block 34 of
 * `check:frame` holds the rule for every Lab.
 */

const h = vi.hoisted(() => {
  const apiKey = {
    create: vi.fn<(args: unknown) => Promise<{ id: string }>>(async () => ({
      id: "key-1",
    })),
    findMany: vi.fn<(args: unknown) => Promise<unknown[]>>(async () => []),
    updateMany: vi.fn<(args: unknown) => Promise<{ count: number }>>(
      async () => ({ count: 1 }),
    ),
  };
  return { apiKey, dbMock: { apiKey } };
});
vi.mock("@/lib/db", () => ({ db: h.dbMock }));
// The closed writes stand in tests/db/pause.db.test.ts.
vi.mock("@/lib/access/maintenance", () => ({
  assertWritesOpen: async () => undefined,
}));

import {
  createApiKey,
  listApiKeys,
  revokeApiKey,
} from "@/server/services/api-keys";
import { ServiceError } from "@/lib/service-errors";
import { API_KEY_PREFIX } from "@/lib/lab";
import { AREAS } from "@/lib/areas";
import { FUNCTIONS } from "@/server/functions.manifest";

const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER_ORG = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const read = (rel: string) => readFileSync(rel, "utf8").replace(/\r\n/g, "\n");
const messages = (locale: "en" | "de") =>
  JSON.parse(read(`messages/${locale}.json`)) as {
    settings: Record<string, string>;
  };

beforeEach(() => {
  h.apiKey.create.mockClear();
  h.apiKey.findMany.mockClear();
  h.apiKey.updateMany.mockClear();
});

describe("the key service creates worker keys only", () => {
  it("creates a WORKER key without a person behind it", async () => {
    const result = await createApiKey({
      organisationId: ORG,
      name: "Nightly note expiry",
      kind: "worker",
      scopes: ["read", "write"],
    });
    expect(result.id).toBe("key-1");
    expect(result.plaintext.startsWith(API_KEY_PREFIX)).toBe(true);
    expect(h.apiKey.create).toHaveBeenCalledTimes(1);
    const data = (
      h.apiKey.create.mock.calls[0]![0] as { data: Record<string, unknown> }
    ).data;
    expect(data).toMatchObject({
      organisationId: ORG,
      name: "Nightly note expiry",
      kind: "WORKER",
      createdByUserId: null,
      scopes: ["read", "write"],
    });
  });

  it("refuses a personal kind and writes nothing", async () => {
    for (const kind of ["user", "USER", "person", "PERSON", ""]) {
      await expect(
        createApiKey({
          organisationId: ORG,
          name: "My script",
          // A caller that still sends a personal kind (an old form or client).
          kind: kind as "worker",
          scopes: ["read"],
        }),
      ).rejects.toBeInstanceOf(ServiceError);
    }
    expect(h.apiKey.create).not.toHaveBeenCalled();
  });

  it("still lists every key of the organisation, older personal keys included", async () => {
    // No filter on kind: an older personal key stays visible (active ones can
    // be revoked, revoked ones show why a script is refused).
    await listApiKeys(ORG);
    const args = h.apiKey.findMany.mock.calls[0]![0] as {
      where: Record<string, unknown>;
    };
    expect(args.where).toEqual({ organisationId: ORG });
  });

  it("still revokes a key by id inside the organisation only, whatever its kind", async () => {
    await revokeApiKey(ORG, "key-1");
    await revokeApiKey(OTHER_ORG, "key-1");
    const first = h.apiKey.updateMany.mock.calls[0]![0] as {
      where: Record<string, unknown>;
    };
    const second = h.apiKey.updateMany.mock.calls[1]![0] as {
      where: Record<string, unknown>;
    };
    expect(first.where).toEqual({
      id: "key-1",
      organisationId: ORG,
      revokedAt: null,
    });
    expect(second.where).toEqual({
      id: "key-1",
      organisationId: OTHER_ORG,
      revokedAt: null,
    });
  });
});

describe("the key functions stay screen-only, in the kept area `keys`", () => {
  it("keeps the area id (stored scopes may name it) and retitles it worker keys", () => {
    const keys = AREAS.find((area) => area.id === "keys");
    expect(keys?.title).toEqual({ en: "Worker keys", de: "Worker-Schlüssel" });
    for (const id of ["listApiKeys", "createApiKey", "revokeApiKey"] as const) {
      expect(FUNCTIONS[id].area).toBe("keys");
      expect(FUNCTIONS[id].rest).toHaveProperty("excluded");
      expect(FUNCTIONS[id].mcp).toHaveProperty("excluded");
    }
  });
});

describe("the settings screen", () => {
  const page = read("src/app/(app)/settings/page.tsx");
  const actions = read("src/server/actions/api-keys.ts");

  it("offers no choice of kind and never takes the kind from the form", () => {
    expect(page).not.toMatch(/name="kind"/);
    expect(page).not.toMatch(/value="user"/);
    expect(actions).not.toMatch(/formData\.get\("kind"\)/);
    expect(actions).toMatch(/kind: "worker"/);
    // A worker key has no person behind it, so the action hands none over.
    expect(actions).not.toMatch(/createdByUserId/);
  });

  it("points to the Suite's key page through the Suite base URL, never a fixed host", () => {
    expect(page).toMatch(/href=\{`\$\{suite\}\/settings\/access`\}/);
    expect(page).toMatch(/suiteBaseUrl\(platformUrl\(\)\)/);
    expect(page).not.toMatch(/https:\/\/[a-z.]*beyondles\.ai/);
    expect(page.match(/t\("programKeysNote"\)/g)).toHaveLength(1);
    // The note stands above the worker key form.
    expect(page.indexOf('t("programKeysNote")')).toBeLessThan(
      page.indexOf("createApiKeyAction}"),
    );
  });

  it("marks an older personal key instead of offering the kind", () => {
    expect(page).toMatch(/t\("keyKindPersonalOld"\)/);
  });

  it("is titled worker keys in both languages, with the note to the Suite", () => {
    const en = messages("en").settings;
    const de = messages("de").settings;
    expect(en.apiKeysTitle).toBe("Worker keys");
    expect(de.apiKeysTitle).toBe("Worker-Schlüssel");
    expect(en.programKeysNote).toBe(
      "Keys for your programs are created in the Beyondles Suite.",
    );
    expect(de.programKeysNote).toBe(
      "Schlüssel für Ihre Programme erstellen Sie in der Beyondles Suite.",
    );
    expect(en.createKey).toBe("Create worker key");
    expect(de.createKey).toBe("Worker-Schlüssel anlegen");
    for (const gone of ["keyKind", "keyKindUser", "ownerYou"]) {
      expect(en[gone]).toBeUndefined();
      expect(de[gone]).toBeUndefined();
    }
  });

  it("never says that keys for programs are made on this page", () => {
    const en = messages("en").settings;
    const de = messages("de").settings;
    expect(en.intro).toBe(
      "The Lab's worker keys, a note on keys for your programs, and where your team is managed.",
    );
    expect(de.intro).toBe(
      "Die Worker-Schlüssel des Labs, ein Hinweis zu Schlüsseln für Ihre Programme und wo Ihr Team verwaltet wird.",
    );
  });

  it("tells how to replace an older full access key by its kind (a program goes to the Suite)", () => {
    const en = messages("en").settings;
    const de = messages("de").settings;
    // A worker key is replaced here, a program's older personal key by a
    // Beyondles key from the Suite: the Lab no longer makes personal keys.
    expect(en.scopeFull).toMatch(/new worker key/);
    expect(de.scopeFull).toMatch(/neuen Worker-Schlüssel/);
    expect(en.scopeFullProgram).toMatch(/Beyondles key from the Suite/);
    expect(de.scopeFullProgram).toMatch(/Beyondles-Schlüssel aus der Suite/);
    expect(page).toMatch(/"scopeFullProgram"/);
    const frame = read("docs/FRAME.md");
    expect(frame).not.toMatch(/Their owners narrow them by/);
    expect(frame).toMatch(/Beyondles key from the Suite \(Settings, Access\)/);
  });

  it('explains worker keys in plain words, the keys named (never a bare German "Sie")', () => {
    const en = messages("en").settings;
    const de = messages("de").settings;
    expect(en.apiKeysIntro).not.toMatch(
      /plaintext|organisation-wide rows|acts in the view|machines and agents/i,
    );
    expect(de.apiKeysIntro).not.toMatch(
      /Klartext|organisationsweite Zeilen|in der Sicht der Person|Maschinen und Agenten/i,
    );
    expect(de.apiKeysIntro).not.toMatch(/(^|[.!?]\s+)Sie (sehen|handeln)/);
  });
});

describe("docs and the stdio bridge send people to the Suite for program keys", () => {
  it("the MCP bridge asks for a Beyondles key", () => {
    expect(read("mcp/server.mjs")).toMatch(
      /Beyondles key from the Beyondles Suite/,
    );
    expect(read("mcp/README.md")).toMatch(/x-api-key: bk_/);
  });

  it("the simulation takes a Beyondles key", () => {
    expect(read("scripts/simulate.ts")).toMatch(/Beyondles key from the Suite/);
    expect(read("docs/SIMULATION.md")).not.toMatch(/a Lab API key/);
  });

  it("the frame docs and the PR template carry the rule", () => {
    expect(read("docs/FRAME.md")).toMatch(
      /\*\*34 No personal key in the Lab\.\*\*/,
    );
    // The block 34 entry names both test files that hold it.
    const entry = read("docs/FRAME.md").split("**34 No personal key")[1] ?? "";
    const enforced = entry.slice(0, entry.indexOf("\n- **"));
    expect(enforced).toMatch(/tests\/unit\/keys-only-in-suite\.test\.ts/);
    expect(enforced).toMatch(/tests\/unit\/personal-keys-check\.test\.ts/);
    expect(read("CLAUDE.md")).toMatch(/block 34/i);
    expect(read("AGENTS.md")).toMatch(/block 34/i);
    expect(read("docs/BUILDING.md")).toMatch(/Keys for programs/);
    expect(read(".github/pull_request_template.md")).toMatch(/personal key/);
  });
});
