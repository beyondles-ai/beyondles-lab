import { randomUUID } from "node:crypto";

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

import { isWritingFunction } from "@/lib/doors/access-checks";
import type { FunctionId } from "@/server/functions.manifest";

import { intlServer } from "../support/render-page";
import { actorOf, companyKeyActor, seedThing } from "./actors";
import { testDatabaseUrl } from "./database-url";
import { ACCESS_TABLES, dropOrg, seedOrg, type SeededOrg } from "./seed";

/**
 * Every writing function of this Lab, called while the writes of its
 * organisation are closed (Dev #453, contract 19.2 and 24x.4), on real rows and
 * the real switch. Which doors ask at all: tests/unit/pause-doors.test.ts.
 */
const h = vi.hoisted(() => ({
  session: null as Record<string, unknown> | null,
  asked: 0,
}));
vi.mock("server-only", () => ({}));
vi.mock("next-intl/server", () => intlServer);
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ set: vi.fn(), delete: vi.fn() }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT ${url}`);
  },
}));
vi.mock("@/lib/rbac", () => ({
  requireFreshAccessOrNull: async () => h.session,
  requireAccessOrNull: async () => h.session,
}));
vi.mock("@/lib/platform/llm", async (original) => ({
  ...(await original<typeof import("@/lib/platform/llm")>()),
  complete: async () => {
    h.asked += 1;
    return { ok: true, text: "Short." };
  },
}));

const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;

const { db } = await import("@/lib/db");
const { closeWrites, forgetMaintenance, openWrites } =
  await import("@/lib/access/maintenance");
const { pausedCode } = await import("@/lib/access/action-guard");
const { pausedResponse } = await import("@/lib/access/paused-response");
const { withErrorEnvelope } = await import("@/lib/api-errors");
const { actionErrorCode } = await import("@/lib/service-errors");
const { FUNCTIONS } = await import("@/server/functions.manifest");
const { PAUSE_OPEN_DOORS, PAUSE_SAVES_NOTHING } =
  await import("@/server/pause-open-doors");
const notes = await import("@/server/services/notes");
const sections = await import("@/server/services/note-sections");
const { summariseNote } = await import("@/server/services/note-summary");
const keys = await import("@/server/actions/api-keys");

const TABLES = [
  "notes",
  "note_sections",
  "api_keys",
  ...ACCESS_TABLES,
] as const;

const { deleteOrganisation } =
  await import("@/server/services/platform-delete");

describe.skipIf(!url)("while the writes are closed", () => {
  const client = new Client({ connectionString: url });
  const [anna, ben] = [randomUUID(), randomUUID()];
  let org: SeededOrg;
  let other: SeededOrg;

  const close = (id: string) =>
    closeWrites(id, { wait: async () => undefined });
  const annaIn = (inside: SeededOrg) =>
    actorOf(inside.id, { userId: anna, admin: true });

  /** Every row of the organisation, as it stands in the database. */
  const rowsOf = async ({ id }: SeededOrg) => {
    const all: Record<string, unknown[]> = {};
    for (const table of TABLES) {
      const column = table.startsWith("access_")
        ? "organisation_id"
        : '"organisationId"';
      const { rows } = await client.query(
        `SELECT to_jsonb(t) AS row FROM ${table} t WHERE ${column} = $1 ORDER BY to_jsonb(t)::text`,
        [id],
      );
      all[table] = rows.map(({ row }) => row);
    }
    return all;
  };

  /** One thing of each kind in the organisation, all Anna's or the Lab's. */
  async function seeded(inside: SeededOrg) {
    const note = await seedThing(client, inside, { ownerUserId: anna });
    const section = await seedThing(client, inside, { noteId: note });
    await seedThing(client, inside, {
      managedBy: inside.place,
      createdAt: new Date(Date.now() - 400 * 86_400_000),
    });
    const key = await db.apiKey.create({
      data: {
        organisationId: inside.id,
        name: "Nightly",
        keyHash: randomUUID(),
        kind: "WORKER",
        scopes: ["read"],
      },
    });
    return { note, section, key: key.id };
  }
  type Seeded = Awaited<ReturnType<typeof seeded>>;

  const form = (values: Record<string, string>): FormData => {
    const data = new FormData();
    for (const [name, value] of Object.entries(values)) data.set(name, value);
    return data;
  };

  /** How each writing function of the manifest is called. A new one has to be added, else the first test fails. */
  const CALLS: Partial<
    Record<FunctionId, (inside: SeededOrg, on: Seeded) => Promise<unknown>>
  > = {
    createNote: async (inside) =>
      notes.createNote(await annaIn(inside), { title: "New", body: "" }),
    updateNote: async (inside, { note }) =>
      notes.updateNote(await annaIn(inside), note, { title: "Changed" }),
    deleteNote: async (inside, { note }) =>
      notes.deleteNote(await annaIn(inside), note),
    expireNotes: async (inside) =>
      notes.expireNotes(companyKeyActor(inside.id), {
        olderThanDays: 365,
        dryRun: false,
      }),
    summariseNote: async (inside, { note }) =>
      summariseNote(await annaIn(inside), note),
    createNoteSection: async (inside, { note }) =>
      sections.createNoteSection(await annaIn(inside), note, {
        title: "New",
        body: "",
      }),
    updateNoteSection: async (inside, { section }) =>
      sections.updateNoteSection(await annaIn(inside), section, {
        title: "Changed",
      }),
    deleteNoteSection: async (inside, { section }) =>
      sections.deleteNoteSection(await annaIn(inside), section),
    createApiKey: async () => keys.createApiKeyAction(form({ name: "New" })),
    revokeApiKey: async (_, { key }) =>
      keys.revokeApiKeyAction(form({ keyId: key })),
  };
  const writing = Object.entries(FUNCTIONS)
    .filter(([id, entry]) => isWritingFunction(id, entry))
    .map(([id]) => id as FunctionId);

  /** The code a door answers with: from the one mapping, or in the address a form leads back to. */
  const codeOf = async (call: Promise<unknown>): Promise<string> => {
    try {
      await call;
      return "done";
    } catch (error) {
      const to = /^REDIRECT (.*)/.exec((error as Error).message)?.[1];
      if (to === undefined) return actionErrorCode(error);
      return new URL(to, "http://lab").searchParams.get("error") ?? "done";
    }
  };

  beforeAll(async () => {
    await client.connect();
    org = await seedOrg(client);
    other = await seedOrg(client);
  });
  beforeEach(() => {
    for (const method of ["warn", "log", "error"] as const)
      vi.spyOn(console, method).mockImplementation(() => undefined);
    // The deletion guard is not what is asked here.
    vi.stubEnv("EXPIRE_NOTES_MAX_SHARE", "1");
    // Nothing of this test reaches the platform.
    vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }));
    h.session = { organisationId: org.id, userId: anna, isAdmin: true };
    h.asked = 0;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    const ids = [org.id, other.id];
    for (const table of ["note_sections", "notes", "api_keys"])
      await client.query(
        `DELETE FROM ${table} WHERE "organisationId" = ANY($1)`,
        [ids],
      );
    for (const table of ACCESS_TABLES)
      await client.query(
        `DELETE FROM ${table} WHERE organisation_id = ANY($1)`,
        [ids],
      );
    forgetMaintenance();
  });
  afterAll(async () => {
    for (const one of [org, other]) await dropOrg(client, one);
    await client.end();
    await db.$disconnect();
  });

  it("this file calls every writing function of the manifest", () => {
    expect(Object.keys(CALLS).sort()).toEqual([...writing].sort());
  });

  describe.each(writing)("%s", (fn) => {
    const goesOn = fn in PAUSE_OPEN_DOORS || fn in PAUSE_SAVES_NOTHING;

    it(
      goesOn
        ? "goes on and saves nothing"
        : "answers maintenance and leaves every row as it was",
      async () => {
        const on = await seeded(org);
        await close(org.id);
        const before = await rowsOf(org);
        expect(await codeOf(CALLS[fn]!(org, on))).toBe(
          goesOn ? "done" : "maintenance",
        );
        expect(await rowsOf(org)).toEqual(before);
      },
    );

    it("works again after the opening", async () => {
      const on = await seeded(org);
      await close(org.id);
      await codeOf(CALLS[fn]!(org, on));
      await openWrites(org.id);
      const before = await rowsOf(org);
      expect(await codeOf(CALLS[fn]!(org, on))).toBe("done");
      if (!goesOn) expect(await rowsOf(org)).not.toEqual(before);
    });
  });

  it("another organisation goes on", async () => {
    const on = await seeded(other);
    await close(org.id);
    expect(await codeOf(CALLS.updateNote!(other, on))).toBe("done");
    expect(await codeOf(CALLS.deleteNoteSection!(other, on))).toBe("done");
  });

  it("attack: a hidden thing, an unknown id and a thing of one's own answer with the same bytes", async () => {
    const mine = await seedThing(client, org, { ownerUserId: ben });
    const hidden = await seedThing(client, org, {
      ownerUserId: anna,
      title: "Secret plan",
    });
    const hiddenPart = await seedThing(client, org, { noteId: hidden });
    const minePart = await seedThing(client, org, { noteId: mine });
    const who = await actorOf(org.id, { userId: ben });
    const said = async (call: () => Promise<unknown>) => {
      const response = await withErrorEnvelope(async () =>
        Response.json(await call()),
      );
      return JSON.stringify([
        response.status,
        [...response.headers],
        await response.text(),
      ]);
    };
    const onNote = [mine, hidden, randomUUID(), "no id at all"];
    const onSection = [minePart, hiddenPart, randomUUID(), "no id at all"];
    const calls: [string[], (id: string) => Promise<unknown>][] = [
      [onNote, (id) => notes.updateNote(who, id, { title: "x" })],
      [onNote, (id) => notes.deleteNote(who, id)],
      [
        onNote,
        (id) => sections.createNoteSection(who, id, { title: "x", body: "" }),
      ],
      [onSection, (id) => sections.updateNoteSection(who, id, { title: "x" })],
      [onSection, (id) => sections.deleteNoteSection(who, id)],
    ];
    await close(org.id);
    const answers = new Set<string>();
    for (const [ids, call] of calls)
      for (const id of ids) answers.add(await said(() => call(id)));
    expect([...answers]).toHaveLength(1);
    const [answer] = answers;
    expect(answer).toContain("[503,");
    expect(answer).not.toContain("Secret");
    // Open again the two are told apart, so the test asks about something.
    await openWrites(org.id);
    const open = await Promise.all(
      [mine, hidden].map((id) =>
        said(() => notes.updateNote(who, id, { title: "x" })),
      ),
    );
    expect(open[0]).not.toBe(open[1]);
  });

  it("the platform erases a whole organisation: not while it moves, and done when asked again after the opening", async () => {
    const gone = await seedOrg(client);
    const id = await seedThing(client, gone, { ownerUserId: anna });
    const there = () => db.note.count({ where: { id } });
    await close(gone.id);
    // As the platform spells it, and as it asks a second time.
    for (const asked of [gone.id, gone.id.toUpperCase()]) {
      const answer = await deleteOrganisation(asked, randomUUID());
      expect(answer.ok).toBe(false);
      expect(answer.items).toEqual([
        expect.objectContaining({
          outcome: "failed",
          detail: expect.stringMatching(/paused/),
        }),
      ]);
    }
    expect(await there()).toBe(1);
    await openWrites(gone.id);
    expect((await deleteOrganisation(gone.id, randomUUID())).ok).toBe(true);
    expect(await there()).toBe(0);
  });

  /** The two doors for people without a sign-in, as a Lab builds them. The template has none. */
  describe("a visitor", () => {
    const save = (title: string) =>
      db.note.create({
        data: { organisationId: org.id, title, managedBy: org.place },
      });
    const book = async (request: Request): Promise<Response> => {
      if ((await pausedCode(org.id)) !== null) return pausedResponse(request);
      await save(await request.text());
      return Response.json({ success: true });
    };
    /** Stands in `PAUSE_OPEN_DOORS` of such a Lab, so it does not ask. */
    const unsubscribe = async (request: Request): Promise<Response> => {
      await save(`no more mails: ${await request.text()}`);
      return Response.json({ success: true });
    };
    const send = (accept: string) =>
      new Request("http://lab/api/public/book", {
        method: "POST",
        headers: { accept },
        body: "Eva",
      });

    it("gets the plain page, and nothing is stored", async () => {
      await close(org.id);
      const response = await book(send("text/html"));
      expect(response.status).toBe(503);
      expect(await response.text()).toContain("<h1>");
      expect((await book(send("application/json"))).status).toBe(503);
      expect(await db.note.count({ where: { organisationId: org.id } })).toBe(
        0,
      );
      await openWrites(org.id);
      expect((await book(send("text/html"))).status).toBe(200);
      expect(await db.note.count({ where: { organisationId: org.id } })).toBe(
        1,
      );
    });

    it("can say no all the same", async () => {
      await close(org.id);
      expect((await unsubscribe(send("text/html"))).status).toBe(200);
      expect(
        await db.note.findMany({
          where: { organisationId: org.id },
          select: { title: true },
        }),
      ).toEqual([{ title: "no more mails: Eva" }]);
    });
  });
});
