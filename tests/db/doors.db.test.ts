import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import { NextRequest } from "next/server";
import { Client } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

vi.mock("server-only", () => ({}));
const h = vi.hoisted(() => ({ session: null as unknown }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT ${url}`);
  },
}));
vi.mock("@/lib/rbac", async (original) => ({
  ...(await original<typeof import("@/lib/rbac")>()),
  requireAccessOrNull: async () => h.session,
}));

import type { AuditActor, AuditLine } from "@/lib/platform-client/core/types";

import { testDatabaseUrl } from "./database-url";
import { actorOf, contextOf, seedThing } from "./actors";
import { dropOrg, seedOrg, type SeededOrg } from "./seed";

/**
 * HEADLESS BY CONSTRUCTION, end to end on the example and on real rows: the
 * same function through the screen (server action), REST (`/api/v1`) and MCP
 * (`/api/mcp`) writes the same row and the same audit line, and refuses the
 * same. Local mode (no Suite, no platform door): a key gets the local view of
 * its creator, and the release gate is not applied.
 */
const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;

const { db } = await import("@/lib/db");
const { __setAuditWriterForTests } = await import("@/lib/audit");
const { hashApiKey } = await import("@/lib/api-keys");
const { API_KEY_PREFIX } = await import("@/lib/lab");
const { __resetRateLimitForTests } = await import("@/lib/rate-limit");
const { closeWrites, forgetMaintenance, openWrites } =
  await import("@/lib/access/maintenance");
const { POST: mcpRoute } = await import("@/app/api/mcp/route");
const notesRoute = await import("@/app/api/v1/notes/route");
const noteRoute = await import("@/app/api/v1/notes/[noteId]/route");
const sectionsRoute =
  await import("@/app/api/v1/notes/[noteId]/sections/route");
const sectionRoute =
  await import("@/app/api/v1/notes/[noteId]/sections/[sectionId]/route");
const summariseRoute =
  await import("@/app/api/v1/notes/[noteId]/summarise/route");
const { POST: expireRoute } =
  await import("@/app/api/v1/worker/expire-notes/route");
const actions = await import("@/server/actions/notes");
const sectionActions = await import("@/server/actions/note-sections");

const KEYS = {
  rw: { kind: "USER", scopes: ["read", "write"] },
  read: { kind: "USER", scopes: ["read"] },
  legacy: { kind: "USER", scopes: ["*"] },
  worker_rw: { kind: "WORKER", scopes: ["read", "write"] },
  worker_job: { kind: "WORKER", scopes: ["write", "notes:delete"] },
  foreign: { kind: "USER", scopes: ["*"] },
} as const;
type Key = keyof typeof KEYS;

describe.skipIf(!url)("one function, three doors", () => {
  const client = new Client({ connectionString: url });
  const anna = randomUUID();
  const ben = randomUUID();
  const secret = randomUUID();
  let org: SeededOrg;
  let other: SeededOrg;
  let audit: { actor: AuditActor; line: AuditLine }[];
  let restoreAudit: () => void;

  const add = (seed: Parameters<typeof seedThing>[2]) =>
    seedThing(client, org, seed);
  const plain = (key: Key) => `${API_KEY_PREFIX}${key}_${secret}`;
  const request = (address: string, key: Key, method = "GET", body?: unknown) =>
    new NextRequest(`http://lab.test${address}`, {
      method,
      headers: {
        "x-api-key": plain(key),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  /** Every call lands on the real handler of its address, as in Next.js. */
  async function route(req: NextRequest): Promise<Response> {
    const { pathname } = new URL(req.url);
    const found =
      /^\/api\/v1\/notes(?:\/([^/]+))?(?:\/(sections|summarise)(?:\/([^/]+))?)?$/.exec(
        pathname,
      );
    if (!found) throw new Error(`unexpected call ${req.method} ${pathname}`);
    const [, noteId, part, sectionId] = found;
    const handlers = (part === "summarise"
      ? summariseRoute
      : sectionId
        ? sectionRoute
        : part
          ? sectionsRoute
          : noteId
            ? noteRoute
            : notesRoute) as unknown as Record<
      string,
      (request: Request, context: unknown) => Promise<Response>
    >;
    return handlers[req.method](req, {
      params: Promise.resolve({ noteId, sectionId }),
    });
  }
  const call = async (
    address: string,
    key: Key,
    method = "GET",
    body?: unknown,
  ) => {
    const res = await route(request(address, key, method, body));
    return {
      status: res.status,
      headers: res.headers,
      body: (await res.json()) as {
        data?: never;
        error?: { code: string; message: string };
      },
    };
  };
  const rpc = (name: string, args: Record<string, unknown>) => ({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: `examplelab_${name}`, arguments: args },
  });
  async function tool(key: Key, name: string, args: Record<string, unknown>) {
    const res = await mcpRoute(
      request("/api/mcp", key, "POST", rpc(name, args)),
    );
    const { result } = (await res.json()) as {
      result: { isError?: boolean; content: { text: string }[] };
    };
    return { isError: result.isError === true, text: result.content[0].text };
  }
  const form = (values: Record<string, string>) => {
    const data = new FormData();
    for (const [name, value] of Object.entries(values)) data.set(name, value);
    return data;
  };
  const signIn = async (userId: string) => {
    const actor = await actorOf(org.id, { userId });
    h.session = {
      organisationId: org.id,
      token: "suite-session-token",
      access: contextOf(org.id, { userId }),
      caller: actor.caller,
      isAdmin: false,
    };
  };

  beforeAll(async () => {
    await client.connect();
    org = await seedOrg(client);
    other = await seedOrg(client);
    for (const [name, { kind, scopes }] of Object.entries(KEYS)) {
      await db.apiKey.create({
        data: {
          organisationId: name === "foreign" ? other.id : org.id,
          name,
          kind,
          scopes: [...scopes],
          keyHash: hashApiKey(plain(name as Key)),
          createdByUserId: kind === "WORKER" ? null : anna,
        },
      });
    }
  });
  beforeEach(async () => {
    for (const name of [
      "NEXT_PUBLIC_PLATFORM_URL",
      "PLATFORM_API_URL",
      "PLATFORM_API_KEY",
      "BRAIN_API_URL",
      "MCP_SELF_BASE_URL",
      "PORT",
    ])
      vi.stubEnv(name, "");
    vi.stubEnv("EXPIRE_NOTES_MAX_SHARE", "1");
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string, init?: RequestInit) => {
        const { pathname, search } = new URL(input);
        return route(
          new NextRequest(`http://lab.test${pathname}${search}`, init as never),
        );
      }),
    );
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    forgetMaintenance();
    audit = [];
    restoreAudit = __setAuditWriterForTests(async (actor, line) => {
      audit.push({ actor, line });
      return true;
    });
    await signIn(anna);
  });
  afterEach(async () => {
    restoreAudit();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    __resetRateLimitForTests();
    for (const table of ["access_entries", "access_events"])
      await client.query(`DELETE FROM ${table} WHERE organisation_id = $1`, [
        org.id,
      ]);
    await client.query(`DELETE FROM notes WHERE "organisationId" = $1`, [
      org.id,
    ]);
  });
  afterAll(async () => {
    await client.query(`DELETE FROM job_runs WHERE name = 'expire-notes'`);
    await dropOrg(client, org);
    await dropOrg(client, other);
    await client.end();
    await db.$disconnect();
  });

  it("createNote writes the same row and the same audit line from the screen, REST and MCP", async () => {
    await expect(
      actions.createNoteAction(form({ title: "Plan", body: "" })),
    ).rejects.toThrow("REDIRECT /notes");
    expect(
      (
        await call("/api/v1/notes", "rw", "POST", {
          title: "Plan",
          visibility: "private",
        })
      ).status,
    ).toBe(201);
    expect((await tool("rw", "create_note", { title: "Plan" })).isError).toBe(
      false,
    );

    const rows = await db.note.findMany({ where: { organisationId: org.id } });
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row).toMatchObject({
        title: "Plan",
        body: "",
        ownerUserId: anna,
        createdBy: anna,
        accessKeys: [`user:${anna}=own`],
      });
    }
    for (const { line } of audit) {
      expect(line).toMatchObject({
        organisationId: org.id,
        action: "object.created",
        details: { visibility: "private" },
      });
      expect(JSON.stringify(line)).not.toContain("Plan");
    }
    // Only the actor FORM differs: the screen has the person's token, a key names its creator.
    expect(audit.map(({ actor }) => actor)).toEqual([
      { token: "suite-session-token" },
      { actorUserId: anna },
      { actorUserId: anna },
    ]);
  });

  it("deleteNote moves to the trash from all three, and says the same", async () => {
    const ids = [
      await add({ ownerUserId: anna }),
      await add({ ownerUserId: anna }),
      await add({ ownerUserId: anna }),
    ];
    await expect(
      actions.deleteNoteAction(form({ noteId: ids[0] })),
    ).rejects.toThrow(/REDIRECT \/notes$/);
    expect(
      (await call(`/api/v1/notes/${ids[1]}`, "legacy", "DELETE")).body,
    ).toEqual({ data: { id: ids[1], deleted: true } });
    expect(
      (await tool("legacy", "delete_note", { noteId: ids[2] })).isError,
    ).toBe(false);
    const rows = await db.note.findMany({
      where: { id: { in: ids } },
      select: { deletedAt: true, deletedBy: true },
    });
    expect(
      rows.every((row) => row.deletedAt !== null && row.deletedBy === anna),
    ).toBe(true);
    expect(audit.map(({ line }) => [line.action, line.objectId])).toEqual(
      ids.map((id) => ["object.deleted", id]),
    );
  });

  it("the same refusals everywhere: too low, and not there", async () => {
    const seen = await add({
      ownerUserId: ben,
      entries: [[`user:${anna}`, "see"]],
    });
    const hidden = await add({ ownerUserId: ben, title: "Hidden title" });
    for (const [id, status, code] of [
      [seen, 403, "forbidden"],
      [hidden, 404, "not_found"],
      [randomUUID(), 404, "not_found"],
    ] as const) {
      const rest = await call(`/api/v1/notes/${id}`, "legacy", "DELETE");
      expect([rest.status, rest.body.error?.code]).toEqual([status, code]);
      expect(
        (await call(`/api/v1/notes/${id}`, "rw", "PATCH", { title: "x" }))
          .status,
      ).toBe(status);
      expect(
        (
          await call(`/api/v1/notes/${id}/sections`, "rw", "POST", {
            title: "x",
          })
        ).status,
      ).toBe(status);
      const summary = await call(
        `/api/v1/notes/${id}/summarise`,
        "legacy",
        "POST",
      );
      expect([summary.status, summary.body.error?.code]).toEqual([
        status,
        code,
      ]);
      for (const [name, args] of [
        ["update_note", { noteId: id, title: "x" }],
        ["delete_note", { noteId: id }],
        ["summarise_note", { noteId: id }],
      ] as const) {
        const answer = await tool("legacy", name, args);
        expect(answer.isError).toBe(true);
        expect(answer.text).toMatch(
          new RegExp(`^${code} \\(HTTP ${status}\\): `),
        );
      }
      await expect(
        actions.updateNoteAction(form({ noteId: id, title: "x" })),
      ).rejects.toThrow(`REDIRECT /notes/${id}?error=${code}`);
      await expect(
        actions.deleteNoteAction(form({ noteId: id })),
      ).rejects.toThrow(`REDIRECT /notes/${id}?error=${code}`);
      expect(
        await actions.summariseNoteAction(null, form({ noteId: id })),
      ).toEqual({ error: code });
    }
    // An unknown id and one he may not know about: the same bytes.
    const answers = await Promise.all(
      [hidden, randomUUID()].map((id) => call(`/api/v1/notes/${id}`, "legacy")),
    );
    expect(answers[0].body).toEqual(answers[1].body);
    expect(audit).toEqual([]);
    expect(
      await db.note.count({
        where: { organisationId: org.id, deletedAt: null, title: "x" },
      }),
    ).toBe(0);
  });

  it("sections: the same function from the screen, REST and MCP", async () => {
    const noteId = await add({ ownerUserId: anna });
    await expect(
      sectionActions.createNoteSectionAction(
        form({ noteId, title: "A", body: "" }),
      ),
    ).rejects.toThrow(new RegExp(`REDIRECT /notes/${noteId}$`));
    const made = await call(`/api/v1/notes/${noteId}/sections`, "rw", "POST", {
      title: "B",
    });
    expect(made.status).toBe(201);
    expect(
      (await tool("rw", "create_note_section", { noteId, title: "C" })).isError,
    ).toBe(false);
    const listed = await call(`/api/v1/notes/${noteId}/sections`, "read");
    const sections = (
      listed.body as unknown as { data: { id: string; title: string }[] }
    ).data;
    expect(sections.map((one) => one.title)).toEqual(["A", "B", "C"]);
    const [a, b, c] = sections.map((one) => one.id);

    await expect(
      sectionActions.updateNoteSectionAction(
        form({ noteId, sectionId: a, title: "A2" }),
      ),
    ).rejects.toThrow(/REDIRECT/);
    expect(
      (
        await call(`/api/v1/notes/${noteId}/sections/${b}`, "rw", "PATCH", {
          title: "B2",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await tool("rw", "update_note_section", {
          noteId,
          sectionId: c,
          title: "C2",
        })
      ).isError,
    ).toBe(false);
    expect(
      JSON.parse(
        (await tool("read", "get_note_section", { noteId, sectionId: a })).text,
      ),
    ).toMatchObject({ data: { title: "A2" } });

    await expect(
      sectionActions.deleteNoteSectionAction(form({ noteId, sectionId: a })),
    ).rejects.toThrow(/REDIRECT/);
    expect(
      (await call(`/api/v1/notes/${noteId}/sections/${b}`, "legacy", "DELETE"))
        .status,
    ).toBe(200);
    expect(
      (await tool("legacy", "delete_note_section", { noteId, sectionId: c }))
        .isError,
    ).toBe(false);
    expect(
      JSON.parse((await tool("read", "list_note_sections", { noteId })).text),
    ).toEqual({ data: [] });
    expect(audit).toHaveLength(9);
  });

  it("a section exists only below its own note, and a bad form changes nothing", async () => {
    const noteId = await add({ ownerUserId: anna });
    const elsewhere = await add({ ownerUserId: anna });
    const id = await add({ noteId, title: "Part" });
    for (const [method, body] of [
      ["GET"],
      ["PATCH", { title: "x" }],
      ["DELETE"],
    ] as const) {
      expect(
        (
          await call(
            `/api/v1/notes/${elsewhere}/sections/${id}`,
            "legacy",
            method,
            body,
          )
        ).status,
      ).toBe(404);
    }
    await expect(
      sectionActions.createNoteSectionAction(form({ noteId, title: " " })),
    ).rejects.toThrow(`REDIRECT /notes/${noteId}?error=invalid_request`);
    await expect(
      sectionActions.updateNoteSectionAction(form({ noteId, sectionId: id })),
    ).rejects.toThrow("?error=invalid_request");
    expect(
      (await db.noteSection.findUniqueOrThrow({ where: { id } })).title,
    ).toBe("Part");
  });

  it("a person who sees the section alone never lands on the note he does not see", async () => {
    const noteId = await add({ ownerUserId: ben });
    const id = await add({
      noteId,
      title: "Part",
      ownerUserId: ben,
      inherits: false,
      entries: [[`user:${anna}`, "change"]],
    });
    const own = await add({
      noteId,
      title: "Hers",
      ownerUserId: anna,
      inherits: false,
    });
    const alone = `REDIRECT /notes/sections/${id}`;
    await expect(
      sectionActions.updateNoteSectionAction(
        form({ noteId, sectionId: id, title: "Part 2" }),
      ),
    ).rejects.toThrow(new RegExp(`${alone}$`));
    expect(
      (await db.noteSection.findUniqueOrThrow({ where: { id } })).title,
    ).toBe("Part 2");
    await expect(
      sectionActions.updateNoteSectionAction(form({ noteId, sectionId: id })),
    ).rejects.toThrow(`${alone}?error=invalid_request`);
    await expect(
      sectionActions.deleteNoteSectionAction(form({ noteId, sectionId: own })),
    ).rejects.toThrow(/REDIRECT \/notes$/);
    expect(
      (await db.noteSection.findUniqueOrThrow({ where: { id: own } }))
        .deletedAt,
    ).not.toBeNull();
  });

  it("after deleting a section the person is back on the note he sees", async () => {
    const noteId = await add({ ownerUserId: anna });
    const id = await add({ noteId, title: "Part" });
    await expect(
      sectionActions.deleteNoteSectionAction(form({ noteId, sectionId: id })),
    ).rejects.toThrow(new RegExp(`REDIRECT /notes/${noteId}$`));
  });

  it("who sees a note is no field: owner, organisation and a foreign container are refused with 400", async () => {
    for (const extra of [
      { ownerUserId: ben },
      { organisationId: other.id },
      { managedBy: org.place },
      { visibility: "organisation" },
      { collectionId: randomUUID() },
      { accessKeys: [] },
    ]) {
      const res = await call("/api/v1/notes", "rw", "POST", {
        title: "x",
        ...extra,
      });
      expect([res.status, res.body.error?.code], JSON.stringify(extra)).toEqual(
        [400, "invalid_request"],
      );
    }
    const id = await add({ ownerUserId: anna });
    for (const extra of [
      { visibility: "organisation" },
      { ownerUserId: ben },
    ]) {
      expect(
        (
          await call(`/api/v1/notes/${id}`, "rw", "PATCH", {
            title: "x",
            ...extra,
          })
        ).status,
      ).toBe(400);
    }
    expect(await db.note.count({ where: { organisationId: org.id } })).toBe(1);
  });

  it("scopes decide at the door, whatever the list says", async () => {
    const id = await add({ ownerUserId: anna });
    for (const [key, address, method, body] of [
      ["read", "/api/v1/notes", "POST", { title: "x" }],
      ["read", `/api/v1/notes/${id}`, "PATCH", { title: "x" }],
      ["read", `/api/v1/notes/${id}/sections`, "POST", { title: "x" }],
      ["rw", `/api/v1/notes/${id}`, "DELETE", undefined],
      ["rw", `/api/v1/notes/${id}/summarise`, "POST", undefined],
    ] as const) {
      const res = await call(address, key, method, body);
      expect([res.status, res.body.error?.code]).toEqual([
        403,
        "insufficient_scope",
      ]);
    }
    expect(
      (await tool("read", "update_note", { noteId: id, title: "y" })).text,
    ).toMatch(/^insufficient_scope \(HTTP 403\): /);
    expect(audit).toEqual([]);
  });

  it("two organisations: a key of the other one reaches nothing here (rule R57)", async () => {
    const id = await add({
      ownerUserId: anna,
      entries: [[`org:${org.id}`, "change"]],
    });
    expect((await call(`/api/v1/notes/${id}`, "foreign")).status).toBe(404);
    expect((await call("/api/v1/notes", "foreign")).body).toEqual({ data: [] });
    expect(
      (await call(`/api/v1/notes/${id}`, "foreign", "PATCH", { title: "x" }))
        .status,
    ).toBe(404);
    expect(
      (await call(`/api/v1/notes/${id}`, "foreign", "DELETE")).status,
    ).toBe(404);
    expect((await call(`/api/v1/notes/${id}/sections`, "foreign")).status).toBe(
      404,
    );
    expect((await tool("foreign", "get_note", { noteId: id })).text).toMatch(
      /^not_found/,
    );
  });

  it("a worker key creates for the whole organisation and is written down as the system", async () => {
    const made = await call("/api/v1/notes", "worker_rw", "POST", {
      title: "x",
      visibility: "organisation",
    });
    expect(made.status).toBe(201);
    expect(made.body.data).toMatchObject({
      visibility: "ORGANISATION",
      ownerUserId: "",
      access: { level: "change" },
    });
    expect(audit[0].actor).toEqual({ system: true });
  });

  it("without the platform's AI door a summary answers 503 at every door", async () => {
    const id = await add({ ownerUserId: anna });
    const rest = await call(`/api/v1/notes/${id}/summarise`, "legacy", "POST");
    expect([rest.status, rest.body.error?.code]).toEqual([
      503,
      "ai_not_configured",
    ]);
    expect(
      (await tool("legacy", "summarise_note", { noteId: id })).text,
    ).toMatch(/^ai_not_configured \(HTTP 503\)/);
    expect(
      await actions.summariseNoteAction(null, form({ noteId: id })),
    ).toEqual({ error: "ai_not_configured" });
  });

  describe("worker-triggered route POST /api/v1/worker/expire-notes", () => {
    const run = async (
      key: Key,
      body: Record<string, unknown> = { olderThanDays: 30, dryRun: false },
    ) => {
      const res = await expireRoute(
        request("/api/v1/worker/expire-notes", key, "POST", body),
      );
      return { status: res.status, body: await res.json() };
    };
    const oldNote = () =>
      add({
        managedBy: org.place,
        createdAt: new Date(Date.now() - 400 * 86_400_000),
      });

    it("refuses a USER key, even one with every scope, and a worker key without notes:delete", async () => {
      expect(await run("legacy")).toMatchObject({
        status: 403,
        body: { error: { code: "worker_only" } },
      });
      expect(await run("worker_rw")).toMatchObject({
        status: 403,
        body: { error: { code: "insufficient_scope" } },
      });
    });

    it("the scheduled caller (ops/cron/expire-notes.sh) sends dryRun: false and really erases, as the system", async () => {
      await oldNote();
      const script = readFileSync(
        path.resolve(__dirname, "..", "..", "ops", "cron", "expire-notes.sh"),
        "utf8",
      );
      const body = JSON.parse(
        /^BODY='(.+)'$/m.exec(script)?.[1] ?? "null",
      ) as Record<string, unknown>;
      expect(await run("worker_job", body)).toEqual({
        status: 200,
        body: { data: { deleted: 1, expired: 1, dryRun: false } },
      });
      expect(
        await db.jobRun.findUnique({ where: { name: "expire-notes" } }),
      ).toMatchObject({ lastStatus: "complete" });
      expect(audit).toEqual([
        {
          actor: { system: true },
          line: {
            organisationId: org.id,
            action: "examplelab.notes_expired",
            details: { deleted: 1, olderThanDays: 365 },
          },
        },
      ]);
    });

    it("is a dry run unless the body says otherwise", async () => {
      await oldNote();
      expect((await run("worker_job", { olderThanDays: 30 })).body).toEqual({
        data: { deleted: 0, expired: 1, dryRun: true },
      });
    });

    it("while the writes are closed it answers 503 and erases nothing, and the job waits instead of failing", async () => {
      await oldNote();
      await closeWrites(org.id, { wait: async () => undefined });
      try {
        expect((await run("worker_job")).status).toBe(503);
        expect(
          vi.mocked(console.log).mock.calls.map((line) => String(line[0])),
        ).toContainEqual(
          expect.stringContaining(
            "job=expire-notes status=complete counts=waiting=1",
          ),
        );
        expect(await db.note.count({ where: { organisationId: org.id } })).toBe(
          1,
        );
      } finally {
        await openWrites(org.id);
      }
      expect((await run("worker_job")).body).toMatchObject({
        data: { deleted: 1 },
      });
    });

    it("stops at the deletion guard, and the job is incomplete", async () => {
      vi.stubEnv("EXPIRE_NOTES_MAX_SHARE", "0.1");
      await oldNote();
      expect((await run("worker_job")).status).toBe(409);
      expect(
        vi.mocked(console.log).mock.calls.map((line) => String(line[0])),
      ).toContain(
        "job=expire-notes status=incomplete counts=none error=conflict",
      );
      expect(
        await db.jobRun.findUnique({ where: { name: "expire-notes" } }),
      ).toMatchObject({ lastStatus: "incomplete" });
      expect(await db.note.count({ where: { organisationId: org.id } })).toBe(
        1,
      );
    });
  });

  it("answers 429 with Retry-After once a key is over its limit; another key has its own", async () => {
    vi.stubEnv("API_RATE_LIMIT_PER_MINUTE", "2");
    for (const status of [200, 200, 429]) {
      const res = await call("/api/v1/notes", "rw");
      expect(res.status).toBe(status);
      if (status === 429) {
        expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
        expect(res.body.error?.code).toBe("rate_limited");
      }
    }
    expect((await call("/api/v1/notes", "read")).status).toBe(200);
  });

  it("the MCP door has its own limit and answers JSON-RPC -32029", async () => {
    vi.stubEnv("MCP_RATE_LIMIT_PER_MINUTE", "1");
    await tool("rw", "list_notes", {});
    const res = await mcpRoute(
      request("/api/mcp", "rw", "POST", rpc("list_notes", {})),
    );
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).not.toBeNull();
    expect(((await res.json()) as { error: { code: number } }).error.code).toBe(
      -32029,
    );
  });
});
