import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * The machine doors of the notes example as far as they answer without a
 * thing: what `describe` and the OpenAPI document say, and that a missing
 * scope is refused before the database is asked for anything. The doors on
 * real rows (three doors, one function; two organisations; levels; the worker
 * route; rate limits) are proven in `tests/db/doors.db.test.ts`.
 */

vi.mock("server-only", () => ({}));

const h = vi.hoisted(() => ({
  apiKey: { findUnique: vi.fn(), update: vi.fn() },
  touched: [] as string[],
}));
// Whatever else is asked of the database is written down and refused.
vi.mock("@/lib/db", () => ({
  db: new Proxy({ apiKey: h.apiKey } as Record<string, unknown>, {
    get: (known, name: string) => {
      if (name in known) return known[name];
      if (name === "then") return undefined;
      h.touched.push(name);
      throw new Error(`the database was asked for ${name}`);
    },
  }),
}));

import { GET as describeRoute } from "@/app/api/mcp/describe/route";
import { GET as openApiRoute } from "@/app/api/v1/openapi.json/route";
import { DELETE as deleteNoteRoute, PATCH as patchNoteRoute } from "@/app/api/v1/notes/[noteId]/route";
import { POST as summariseRoute } from "@/app/api/v1/notes/[noteId]/summarise/route";
import { POST as createNoteRoute } from "@/app/api/v1/notes/route";
import { hashApiKey } from "@/lib/api-keys";
import { API_KEY_PREFIX } from "@/lib/lab";
import { __resetRateLimitForTests } from "@/lib/rate-limit";

const KEYS: Record<string, string[]> = { read: ["read"], rw: ["read", "write"] };
const NOTE = { noteId: "99999999-9999-4999-8999-999999999999" };

const req = (path: string, key: string, method = "GET", body?: unknown) =>
  new NextRequest(`http://lab.test${path}`, {
    method,
    headers: { "x-api-key": `${API_KEY_PREFIX}${key}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

beforeEach(() => {
  for (const name of ["NEXT_PUBLIC_PLATFORM_URL", "PLATFORM_API_URL", "PLATFORM_API_KEY"]) vi.stubEnv(name, "");
  h.touched.length = 0;
  h.apiKey.update.mockResolvedValue({});
  h.apiKey.findUnique.mockImplementation(async ({ where }: { where: { keyHash: string } }) => {
    const name = Object.keys(KEYS).find((key) => hashApiKey(`${API_KEY_PREFIX}${key}`) === where.keyHash);
    return name === undefined
      ? null
      : {
          id: `k-${name}`, name, organisationId: "11111111-1111-4111-8111-111111111111", keyHash: where.keyHash,
          createdByUserId: "33333333-3333-4333-8333-333333333333", kind: "USER", scopes: KEYS[name],
          createdAt: new Date("2026-09-01T00:00:00Z"), revokedAt: null, frozenAt: null, lastUsedAt: new Date(),
        };
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  __resetRateLimitForTests();
});

describe("scopes", () => {
  it("a missing scope is refused before any thing is looked for", async () => {
    const at = { params: Promise.resolve(NOTE) };
    const answers = [
      await createNoteRoute(req("/api/v1/notes", "read", "POST", { title: "x" })),
      await patchNoteRoute(req("/api/v1/notes/x", "read", "PATCH", { title: "x" }), at),
      await deleteNoteRoute(req("/api/v1/notes/x", "rw", "DELETE"), at),
      await summariseRoute(req("/api/v1/notes/x/summarise", "rw", "POST"), at),
    ];
    for (const res of answers) {
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("insufficient_scope");
    }
    expect(h.touched).toEqual([]);
  });

  it("describe shows each tool's scopes and whether this key covers them", async () => {
    const body = (await (await describeRoute(req("/api/mcp/describe", "read"))).json()) as {
      tools: { name: string; scopes: string[]; available: boolean }[];
    };
    expect(body.tools.map((t) => [t.name, t.scopes.join("+"), t.available])).toEqual([
      ["examplelab_list_notes", "read", true],
      ["examplelab_get_note", "read", true],
      ["examplelab_create_note", "write", false],
      ["examplelab_update_note", "write", false],
      ["examplelab_delete_note", "write+notes:delete", false],
      ["examplelab_summarise_note", "read+notes:summarise", false],
      ["examplelab_list_note_sections", "read", true],
      ["examplelab_get_note_section", "read", true],
      ["examplelab_create_note_section", "write", false],
      ["examplelab_update_note_section", "write", false],
      ["examplelab_delete_note_section", "write+notes:delete", false],
    ]);
  });
});

describe("GET /api/v1/openapi.json", () => {
  it("is public and describes every REST function from the manifest, with scopes", async () => {
    const res = openApiRoute();
    expect(res.status).toBe(200);
    const doc = (await res.json()) as { openapi: string; paths: Record<string, Record<string, Record<string, unknown>>> };
    expect(doc.openapi).toBe("3.1.0");
    expect(Object.entries(doc.paths).map(([path, item]) => `${path} ${Object.keys(item).sort().join(" ")}`).sort()).toEqual([
      "/api/v1/notes get post",
      "/api/v1/notes/{noteId} delete get patch",
      "/api/v1/notes/{noteId}/sections get post",
      "/api/v1/notes/{noteId}/sections/{sectionId} delete get patch",
      "/api/v1/notes/{noteId}/summarise post",
      "/api/v1/worker/expire-notes post",
    ]);
    expect(doc.paths["/api/v1/notes/{noteId}"].delete["x-required-scopes"]).toEqual(["write", "notes:delete"]);
    expect(doc.paths["/api/v1/worker/expire-notes"].post["x-worker-only"]).toBe(true);
    const body = doc.paths["/api/v1/notes"].post.requestBody as {
      content: { "application/json": { schema: { required: string[]; properties: Record<string, { description?: string }> } } };
    };
    const { required, properties } = body.content["application/json"].schema;
    expect(required).toEqual(["title"]);
    // The two old fields are named as what they are: read only.
    expect(Object.keys(properties)).toEqual(["title", "body", "visibility", "collectionId"]);
    expect(properties.visibility.description).toMatch(/^Read only/);
    const query = doc.paths["/api/v1/notes"].get.parameters as { name: string; in: string }[];
    expect(query.map((p) => `${p.in}:${p.name}`)).toEqual(["query:search", "query:limit"]);
  });
});
