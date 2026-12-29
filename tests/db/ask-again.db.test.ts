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

import type { Actor } from "@/lib/actor";
import type { OnBehalfClaimsAny } from "@/lib/doors/on-behalf";
import type { StoredLevel } from "@/lib/platform-client/core/access-list";

import { accessWorld, setWorldEnv } from "./access-world";
import { actorOf, companyKeyActor, seedThing, type Who } from "./actors";
import { testDatabaseUrl } from "./database-url";
import { dropOrg, seedOrg, type SeededOrg } from "./seed";

/**
 * The level is asked again after a slow or paid call (Dev #453, contract 24x.19
 * and 24y.7), on real rows. The platform is played at the network; the slow
 * call is a function of the test, and what changes meanwhile happens in it.
 */
const h = vi.hoisted(() => ({
  during: async (): Promise<void> => undefined,
  asked: 0,
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/platform/llm", () => ({
  complete: async () => {
    h.asked += 1;
    await h.during();
    return { ok: true, text: "Short." };
  },
}));

const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;
setWorldEnv();

const { db } = await import("@/lib/db");
const { withAccessTx } = await import("@/lib/access/executor");
const { cameByToken, saveIfStill } = await import("@/lib/access/load");
const people = await import("@/lib/access/people");
const { closeWrites, forgetMaintenance, openWrites } =
  await import("@/lib/access/maintenance");
const { withErrorEnvelope } = await import("@/lib/api-errors");
const { P, whereAccess, writeAccess } =
  await import("@/lib/platform-client/core/access-list");
const { accessRegistry } = await import("@/lib/access/registry");
const platform = await import("@/lib/platform/access");
const { __resetReleaseGateForTests } =
  await import("@/lib/tool-door/release-gate");
const { summariseNote } = await import("@/server/services/note-summary");

describe.skipIf(!url)("asked again", () => {
  const client = new Client({ connectionString: url });
  let org: SeededOrg;
  let other: SeededOrg;
  let world: ReturnType<typeof accessWorld>;
  const [anna, ben, cleo] = [randomUUID(), randomUUID(), randomUUID()];
  const team = randomUUID();
  const capability = randomUUID();
  const gone = { code: "not_found", message: "Not found." };
  let errors: string[];

  const add = (seed: Parameters<typeof seedThing>[2] = {}) =>
    seedThing(client, org, { ownerUserId: anna, ...seed });
  const person = (userId: string, over: Partial<Who> = {}) =>
    actorOf(org.id, { userId, ...over });

  /** The list of a thing as it shall be from now on, without the door: what a colleague did meanwhile. */
  async function setEntries(
    type: "note" | "note_section",
    id: string,
    entries: [string, StoredLevel][],
  ): Promise<void> {
    const keys = [...entries.map(([who, level]) => `${who}=${level}`)];
    await client.query(
      `DELETE FROM access_entries WHERE object_type = $1 AND object_id = $2`,
      [type, id],
    );
    await client.query(
      `UPDATE ${type}s SET "accessKeys" = $2, "accessVersion" = "accessVersion" + 1 WHERE id = $1`,
      [id, [`user:${anna}=own`, ...keys]],
    );
    for (const [principal, level] of entries)
      await client.query(
        `INSERT INTO access_entries (organisation_id, object_type, object_id, principal, level, granted_by) VALUES ($1, $2, $3, $4, $5, $6)`,
        [org.id, type, id, principal, level, anna],
      );
  }

  /** The lines of the protocol in this organisation, as they stand in the outbox. */
  const lines = async () =>
    (
      await client.query(
        `SELECT object_type, object_id, action, actor_user_id, via, key_id, before, after FROM access_events WHERE organisation_id = $1`,
        [org.id],
      )
    ).rows;

  const claims = (over: Record<string, unknown>): OnBehalfClaimsAny =>
    ({
      iss: "https://platform.test",
      aud: "examplelab",
      cp: "horaizon",
      org: org.id,
      jti: randomUUID(),
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 300,
      ...over,
    }) as unknown as OnBehalfClaimsAny;

  /** Whoever comes with this token, built by the function of the door. */
  async function byToken(
    over: Record<string, unknown>,
    actor: Partial<Actor> = {},
  ): Promise<Actor> {
    const access = await platform.getTokenAccess(claims(over), {
      coveredCapability: async () => true,
    });
    if (!access.ok) throw new Error(access.reason);
    return {
      ...companyKeyActor(org.id),
      door: "on-behalf",
      credentialId: "obo:test",
      access: access.context,
      caller: access.caller,
      personUserId: access.caller.personUserId,
      ...actor,
    };
  }
  const runOf = (owner: string) =>
    byToken({
      typ: "beyondles-obo-cap+jwt",
      cap: capability,
      owner,
      reach: `person:${owner}`,
      run: "r",
      scp: [],
    });

  async function key(
    over: Partial<{
      kind: "USER" | "WORKER";
      createdByUserId: string;
      organisationId: string;
      scopes: string[];
      createdAt: Date;
      frozenAt: Date;
      revokedAt: Date;
    }> = {},
  ): Promise<string> {
    const { id } = await db.apiKey.create({
      data: {
        organisationId: org.id,
        name: "k",
        keyHash: randomUUID(),
        kind: "WORKER",
        scopes: ["read"],
        ...over,
      },
    });
    return id;
  }

  beforeAll(async () => {
    await client.connect();
    org = await seedOrg(client);
    other = await seedOrg(client);
  });
  beforeEach(() => {
    world = accessWorld(() => org.id);
    world.people.set(anna, {});
    world.people.set(ben, { teams: [team] });
    world.people.set(cleo, { admin: true });
    vi.stubGlobal("fetch", world.fetch);
    platform.__clearAccessCacheForTests();
    __resetReleaseGateForTests();
    forgetMaintenance();
    h.during = async () => undefined;
    h.asked = 0;
    errors = [];
    vi.spyOn(console, "error").mockImplementation((...args) => {
      errors.push(args.map(String).join(" "));
    });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await openWrites(org.id);
    for (const table of ["note_sections", "notes", "api_keys"])
      await client.query(
        `DELETE FROM ${table} WHERE "organisationId" = ANY($1)`,
        [[org.id, other.id]],
      );
    for (const table of ["access_events", "access_entries"])
      await client.query(`DELETE FROM ${table} WHERE organisation_id = $1`, [
        org.id,
      ]);
  });
  afterAll(async () => {
    await dropOrg(client, org);
    await dropOrg(client, other);
    await client.end();
    await db.$disconnect();
  });

  describe("the summary of a note", () => {
    it("comes when nothing changed, and leaves no line", async () => {
      const note = await add({ entries: [[`team:${team}`, "use"]] });
      await add({ ownerUserId: null, noteId: note });
      const actor = await person(ben, { teams: [team] });
      expect(await summariseNote(actor, note)).toEqual({
        id: note,
        summary: "Short.",
      });
      expect(await lines()).toEqual([]);
    });

    it.each([
      ["the list got smaller", 404, (id: string) => setEntries("note", id, [])],
      [
        "it went into the trash",
        404,
        (id: string) =>
          client.query(`UPDATE notes SET "deletedAt" = now() WHERE id = $1`, [
            id,
          ]),
      ],
      [
        "it was locked",
        404,
        (id: string) =>
          client.query(`UPDATE notes SET "lockedAt" = now() WHERE id = $1`, [
            id,
          ]),
      ],
      [
        "it was erased",
        404,
        (id: string) => client.query(`DELETE FROM notes WHERE id = $1`, [id]),
      ],
      [
        "only see is left",
        403,
        (id: string) => setEntries("note", id, [[`user:${ben}`, "see"]]),
      ],
    ] as const)(
      "is withheld when, during the call, %s",
      async (_, status, change) => {
        const note = await add({
          title: "Secret title",
          entries: [[`user:${ben}`, "use"]],
        });
        h.during = async () => void (await change(note));
        await expect(
          summariseNote(await person(ben), note),
        ).rejects.toMatchObject({
          code: status === 404 ? "not_found" : "forbidden",
        });
        expect(h.asked).toBe(1);
        const [line, ...more] = await lines();
        expect(more).toEqual([]);
        expect(line).toMatchObject({
          object_type: "note",
          object_id: note,
          action: "access.result_withheld",
          actor_user_id: ben,
          after: { what: "summary" },
        });
        expect(JSON.stringify(line)).not.toMatch(/Secret|Short/);
      },
    );

    it("is withheld when the person leaves the team of ONE section, which is not named", async () => {
      const note = await add({ entries: [[`user:${ben}`, "use"]] });
      await add({ ownerUserId: null, noteId: note });
      const section = await add({
        noteId: note,
        entries: [[`team:${team}`, "see"]],
      });
      h.during = async () => void world.people.set(ben, {});
      const refused = await summariseNote(
        await person(ben, { teams: [team] }),
        note,
      ).catch((error: unknown) => error);
      expect(refused).toMatchObject(gone);
      const all = await lines();
      expect(all).toHaveLength(1);
      expect(all[0]).toMatchObject({ object_type: "note", object_id: note });
      expect(JSON.stringify(all)).not.toContain(section);
    });

    it("is withheld from somebody who left, although the list still names him", async () => {
      const note = await add({ entries: [[`user:${ben}`, "change"]] });
      h.during = async () => void world.people.set(ben, { gone: true });
      await expect(
        summariseNote(await person(ben), note),
      ).rejects.toMatchObject(gone);
      expect(await lines()).toHaveLength(1);
    });

    it("asks the platform anew, and not the memory of a minute ago", async () => {
      const note = await add({ entries: [[`user:${ben}`, "use"]] });
      // Whoever came with a key was asked for right before, so the answer is remembered.
      expect(await platform.callerOfPerson(org.id, ben)).not.toBeNull();
      h.during = async () => void world.people.set(ben, { noProduct: true });
      await expect(
        summariseNote(await person(ben, { mode: "token" }), note),
      ).rejects.toMatchObject(gone);
    });

    it("is not shown while nobody can tell, although a minute ago somebody could", async () => {
      const note = await add({ entries: [[`user:${ben}`, "use"]] });
      expect(await platform.callerOfPerson(org.id, ben)).not.toBeNull();
      h.during = async () => void (world.platform = "down");
      const answer = await withErrorEnvelope(async () =>
        Response.json(await summariseNote(await person(ben), note)),
      );
      expect(answer.status).toBe(503);
      // Nothing was withheld for want of a right.
      expect(await lines()).toEqual([]);
    });

    it("still comes while the writes are closed: it saves nothing", async () => {
      const note = await add({ entries: [[`user:${ben}`, "use"]] });
      h.during = () => closeWrites(org.id, { wait: async () => undefined });
      expect((await summariseNote(await person(ben), note)).summary).toBe(
        "Short.",
      );
    });

    it("answers a refusal with the same bytes as an id that never was, also when the line cannot be written", async () => {
      const bytes = async (id: string) => {
        const answer = await withErrorEnvelope(async () =>
          Response.json(await summariseNote(await person(ben), id)),
        );
        return [answer.status, await answer.text()];
      };
      const unknown = await bytes(randomUUID());
      const withLine = await add({ entries: [[`user:${ben}`, "use"]] });
      h.during = () => setEntries("note", withLine, []);
      expect(await bytes(withLine)).toEqual(unknown);
      expect(await lines()).toHaveLength(1);

      const without = await add({ entries: [[`user:${ben}`, "use"]] });
      h.during = () => setEntries("note", without, []);
      await client.query(
        `ALTER TABLE access_events ADD CONSTRAINT tp6_no_line CHECK (organisation_id <> '${org.id}') NOT VALID`,
      );
      try {
        expect(await bytes(without)).toEqual(unknown);
      } finally {
        await client.query(
          `ALTER TABLE access_events DROP CONSTRAINT tp6_no_line`,
        );
      }
      expect(await lines()).toHaveLength(1);
      expect(errors.join()).toContain("WITHHELD_NOT_RECORDED");
    });
  });

  describe("how the call came in", () => {
    it("ATTACK: the chat of an admin does not get through with his admin rights", async () => {
      // Only the admins of the Lab hold it, and at the start also Cleo by name.
      const note = await add({
        ownerUserId: null,
        managedBy: org.place,
        entries: [[`user:${cleo}`, "use"]],
      });
      const chat = await byToken({
        typ: "beyondles-obo-via+jwt",
        sub: cleo,
        via: { kind: "agent", id: randomUUID() },
        scp: [],
      });
      // As a person at the screen he would still reach it.
      const now = await platform.callerOfPerson(org.id, cleo);
      expect(now?.principals).toContain(org.place);
      const work = vi.fn(async () => "saved");
      h.during = async () => {
        await client.query(`DELETE FROM access_entries WHERE object_id = $1`, [
          note,
        ]);
        await client.query(`UPDATE notes SET "accessKeys" = $2 WHERE id = $1`, [
          note,
          [`${org.place}=own`],
        ]);
      };
      expect(
        await saveIfStill(chat.caller, "note", note, "use", work, {
          fromToken: true,
        }),
      ).toBe("saved");
      await h.during();
      await expect(
        saveIfStill(chat.caller, "note", note, "see", work, {
          fromToken: true,
        }),
      ).rejects.toMatchObject(gone);
      expect(work).toHaveBeenCalledTimes(1);
    });

    it("a run that sees the note only through its capability goes on, until the entry is taken away", async () => {
      const note = await add({ entries: [[P.cap(capability), "use"]] });
      const run = await runOf(ben);
      expect((await summariseNote(run, note)).id).toBe(note);
      h.during = () => setEntries("note", note, []);
      await expect(summariseNote(run, note)).rejects.toMatchObject(gone);
      const [line] = await lines();
      expect(line).toMatchObject({
        actor_user_id: ben,
        via: { cap: capability },
      });
    });

    it("a run whose owner lost the Lab keeps what its capability got by name, and nothing of his", async () => {
      const byName = await add({ entries: [[P.cap(capability), "use"]] });
      const his = await add({ entries: [[`user:${ben}`, "use"]] });
      const run = await runOf(ben);
      expect((await summariseNote(run, his)).id).toBe(his);
      world.people.set(ben, { noProduct: true });
      expect((await summariseNote(run, byName)).id).toBe(byName);
      await expect(summariseNote(run, his)).rejects.toMatchObject(gone);
      // Somebody who left altogether is refused at the door, and so here.
      world.people.set(ben, { gone: true });
      await expect(summariseNote(run, byName)).rejects.toMatchObject(gone);
    });

    it("an agent of the old kind works in the view of its owner, who is asked again as well", async () => {
      const note = await add({ ownerUserId: ben });
      const agent = await byToken({
        agt: { id: randomUUID(), level: "private", owner: ben },
      });
      expect(agent.caller.personUserId).toBeNull();
      expect((await summariseNote(agent, note)).id).toBe(note);
      h.during = async () => void world.people.set(ben, { gone: true });
      await expect(summariseNote(agent, note)).rejects.toMatchObject(gone);
    });

    it("who has nobody behind him is judged by the list alone", async () => {
      const note = await add({ entries: [[`org:${org.id}`, "use"]] });
      const run = await byToken({
        typ: "beyondles-obo-cap+jwt",
        cap: capability,
        reach: "org",
        run: "r",
        scp: [],
      });
      expect(await people.askedAgain(run.caller, true)).toBeUndefined();
      expect((await summariseNote(run, note)).id).toBe(note);
      h.during = () => setEntries("note", note, []);
      await expect(summariseNote(run, note)).rejects.toMatchObject(gone);
    });

    it.each([
      ["on-behalf", "obo:x"],
      // Sent as x-api-key and exchanged by this Lab: the door reads like that of a key of its own.
      ["api-key", "bk:x"],
      ["worker", "bk:x"],
    ] as const)(
      "a key of the platform is not looked for in this Lab (door %s)",
      async (door, credentialId) => {
        const id = randomUUID();
        const note = await add({
          entries: [
            [`user:${ben}`, "use"],
            [`org:${org.id}`, "use"],
          ],
        });
        const actor = { door, credentialId };
        const personal = await byToken(
          { typ: "beyondles-obo-key+jwt", sub: ben, key: id, scp: [] },
          actor,
        );
        const ofCompany = await byToken(
          { typ: "beyondles-obo-orgkey+jwt", key: id, scp: [] },
          actor,
        );
        for (const one of [personal, ofCompany]) {
          expect(one.caller.keyId).toBe(id);
          expect(cameByToken(one)).toBe(true);
          expect((await summariseNote(one, note)).id).toBe(note);
        }
        h.during = async () => {
          world.people.set(ben, { gone: true });
          world.gate = false;
          __resetReleaseGateForTests();
          world.also = (path) =>
            path.startsWith("/api/registry/released")
              ? {
                  organisationId: org.id,
                  product: "examplelab",
                  kind: "lab",
                  organisationStatus: "active",
                  released: false,
                }
              : undefined;
        };
        for (const one of [personal, ofCompany])
          await expect(summariseNote(one, note)).rejects.toMatchObject(gone);
      },
    );

    it.each(["revokedAt", "frozenAt"] as const)(
      "a key of this Lab dies during the call (%s)",
      async (column) => {
        const note = await add({
          entries: [
            [`user:${ben}`, "use"],
            [`org:${org.id}`, "use"],
          ],
        });
        const own = await key();
        const his = await key({ kind: "USER", createdByUserId: ben });
        const company = companyKeyActor(org.id, own);
        const personal: Actor = {
          ...(await person(ben, { mode: "key" })),
          credentialId: his,
          caller: await platform.personCaller(
            (await person(ben, { mode: "key" })).access,
            { mode: "key", keyId: his, scopes: ["read"] },
          ),
        };
        for (const actor of [company, personal]) {
          expect(cameByToken(actor)).toBe(false);
          h.during = async () => undefined;
          expect((await summariseNote(actor, note)).id).toBe(note);
          h.during = async () =>
            void (await db.apiKey.update({
              where: { id: actor.credentialId },
              data: { [column]: new Date() },
            }));
          await expect(summariseNote(actor, note)).rejects.toMatchObject(gone);
        }
        expect(await lines()).toHaveLength(2);
      },
    );

    it("a key id of this Lab that is in no table is gone, not foreign", async () => {
      const note = await add({ entries: [[`org:${org.id}`, "use"]] });
      await expect(
        summariseNote(companyKeyActor(org.id), note),
      ).rejects.toMatchObject(gone);
    });
  });

  describe("a result that is saved", () => {
    const rename =
      (id: string, title: string) =>
      async (sql: { query(text: string, values: unknown[]): unknown }) => {
        await sql.query(`UPDATE notes SET title = $2 WHERE id = $1`, [
          id,
          title,
        ]);
        return "saved";
      };
    const titleOf = async (id: string) =>
      (await db.note.findUniqueOrThrow({ where: { id } })).title;

    it("is saved in the same transaction, and says whether the list was touched meanwhile", async () => {
      const note = await add({ entries: [[`user:${ben}`, "change"]] });
      const { caller } = await person(ben);
      const seenVersion = (
        await db.note.findUniqueOrThrow({ where: { id: note } })
      ).accessVersion;
      const now = async (_: unknown, found: object) => found;
      expect(
        await saveIfStill(caller, "note", note, "change", now, { seenVersion }),
      ).toEqual({ level: "change", listChanged: false });
      await setEntries("note", note, [
        [`user:${ben}`, "change"],
        [`user:${cleo}`, "see"],
      ]);
      expect(
        await saveIfStill(caller, "note", note, "change", now, { seenVersion }),
      ).toEqual({ level: "change", listChanged: true });

      await expect(
        saveIfStill(caller, "note", note, "change", async (sql, _, tx) => {
          await rename(note, "Half")(sql);
          await tx.note.update({ where: { id: note }, data: { body: "Half" } });
          throw new Error("the save broke");
        }),
      ).rejects.toThrow("the save broke");
      expect(await titleOf(note)).toBe("A title");
      // What `work` itself refuses is no result that was withheld.
      expect(await lines()).toEqual([]);
    });

    it("is not saved while the writes are closed, and that leaves no line", async () => {
      const note = await add();
      const { caller } = await person(anna);
      await closeWrites(org.id, { wait: async () => undefined });
      await expect(
        saveIfStill(caller, "note", note, "change", rename(note, "New")),
      ).rejects.toMatchObject({ code: "maintenance" });
      expect(await titleOf(note)).toBe("A title");
      expect(await lines()).toEqual([]);
    });

    it("is not saved when the platform is silent", async () => {
      const note = await add();
      const { caller } = await person(anna);
      world.platform = "down";
      await expect(
        saveIfStill(caller, "note", note, "change", rename(note, "New")),
      ).rejects.toMatchObject({ name: "AccessUnavailableError" });
      expect(await titleOf(note)).toBe("A title");
    });

    it("is not saved when the NOTE around an inheriting section got smaller", async () => {
      const note = await add({ entries: [[`user:${ben}`, "change"]] });
      const section = await add({ ownerUserId: null, noteId: note });
      const { caller } = await person(ben);
      const work = vi.fn(async () => "saved");
      const save = () =>
        saveIfStill(caller, "note_section", section, "change", work);
      expect(await save()).toBe("saved");
      await setEntries("note", note, []);
      await expect(save()).rejects.toMatchObject(gone);
      expect(work).toHaveBeenCalledTimes(1);
      const [line] = await lines();
      expect(line).toMatchObject({
        object_type: "note_section",
        after: { what: "result" },
      });
    });

    it("a level that is too low for one of the others is a 403, a hidden one a 404", async () => {
      const note = await add({ entries: [[`user:${ben}`, "change"]] });
      const low = await add({ entries: [[`user:${ben}`, "see"]] });
      const hidden = await add();
      const { caller } = await person(ben);
      const work = vi.fn(async () => "saved");
      const also = (...ids: string[]) =>
        saveIfStill(caller, "note", note, "change", work, {
          also: ids.map((id) => ({ type: "note", id, min: "use" })),
        });
      await expect(also(low)).rejects.toMatchObject({ code: "forbidden" });
      await expect(also(low, hidden)).rejects.toMatchObject(gone);
      expect(work).not.toHaveBeenCalled();
      expect((await lines()).map((line) => line.object_id)).toEqual([
        note,
        note,
      ]);
    });

    it("whoever takes the right away meanwhile waits until the save is done", async () => {
      const note = await add({ entries: [[`user:${ben}`, "change"]] });
      const section = await add({ ownerUserId: null, noteId: note });
      const { caller } = await person(ben);
      const owner = (await person(anna)).caller;
      const order: string[] = [];
      let taken: Promise<unknown> = Promise.resolve();
      await saveIfStill(
        caller,
        "note_section",
        section,
        "change",
        async (sql) => {
          taken = withAccessTx((tx) =>
            writeAccess(tx, accessRegistry, {
              ref: { type: "note", id: note, organisationId: org.id },
              caller: owner,
              op: "trash",
            }),
          ).then(() => order.push("taken away"));
          await new Promise((resolve) => setTimeout(resolve, 300));
          await sql.query(`SELECT 1`, []);
          order.push("saved");
        },
      );
      await taken;
      expect(order).toEqual(["saved", "taken away"]);
      await expect(
        saveIfStill(caller, "note_section", section, "change", async () => 1),
      ).rejects.toMatchObject(gone);
    });

    it("many calls over the same things in any order never wait for each other crosswise", async () => {
      const notes = [await add(), await add()].sort();
      const parts: string[] = [];
      // Crossed on purpose: the first part lies in the second note.
      for (const noteId of [notes[1], notes[0], notes[1], notes[0]])
        parts.push(await add({ ownerUserId: null, noteId }));
      const { caller } = await person(anna);
      const things = [
        ...notes.map((id) => ({
          type: "note" as const,
          id,
          min: "see" as const,
        })),
        ...parts.map((id) => ({
          type: "note_section" as const,
          id,
          min: "see" as const,
        })),
      ];
      const done = await Promise.all(
        Array.from({ length: 12 }, (_, round) => {
          const turned = [
            ...things.slice(round % things.length),
            ...things.slice(0, round % things.length),
          ].slice(0, 4);
          const [first, ...also] = round % 2 === 0 ? turned : turned.reverse();
          return saveIfStill(
            caller,
            first.type,
            first.id,
            first.min,
            async () => "saved",
            { also },
          );
        }),
      );
      expect(new Set(done)).toEqual(new Set(["saved"]));
    });
  });

  describe("people who are not here (src/lib/access/people.ts)", () => {
    it("somebody who left, a silent platform, and a place whose owner is gone", async () => {
      const note = await add({
        entries: [
          [`user:${ben}`, "see"],
          [`user:${cleo}`, "see"],
        ],
      });
      const thing = { type: "note", id: note };
      const may = () =>
        people.personsMay({
          organisationId: org.id,
          userIds: [ben, cleo],
          things: [thing],
          min: "see",
        });
      world.people.set(ben, { gone: true });
      const now = await may();
      expect([now.get(ben, thing), now.get(cleo, thing)]).toEqual([
        "no",
        "yes",
      ]);
      platform.__clearAccessCacheForTests();
      world.platform = "down";
      const silent = await may();
      expect([silent.get(ben, thing), silent.get(cleo, thing)]).toEqual([
        "unknown",
        "unknown",
      ]);
      expect(
        await people.whoHears({ ...thing, organisationId: org.id }),
      ).toEqual({ userIds: [], complete: false });

      world.platform = "ok";
      platform.__clearAccessCacheForTests();
      const ofThePlace = await add({ ownerUserId: null, managedBy: org.place });
      // The platform names everybody; only the admin of the Lab really sees it.
      expect(
        await people.whoHears({
          type: "note",
          id: ofThePlace,
          organisationId: org.id,
        }),
      ).toEqual({ userIds: [cleo], complete: true });
      expect(
        await people.peopleBehind({
          ref: { ...thing, organisationId: org.id },
          min: "see",
        }),
      ).toMatchObject({
        complete: true,
        userIds: expect.arrayContaining([anna, cleo]),
      });
    });

    it("a stored company key: yes while it lives, no when frozen, revoked or somebody's own", async () => {
      const id = await key();
      const his = await key({ kind: "USER", createdByUserId: ben });
      const note = await add({ entries: [[`org:${org.id}`, "see"]] });
      const may = (keyId: string) =>
        people.principalMay({
          ref: { type: "note", id: note, organisationId: org.id },
          principal: P.key(keyId),
          min: "see",
        });
      expect(await may(id)).toBe("yes");
      expect(await may(his)).toBe("no");
      await db.apiKey.update({ where: { id }, data: { frozenAt: new Date() } });
      expect(await may(id)).toBe("no");
    });

    it("the caller of a stored starter", async () => {
      const stored = (keyId: string) =>
        people.callerOfStored(org.id, { kind: "key", keyId });
      const company = await key({ scopes: ["read", "write"] });
      expect(await stored(company)).toMatchObject({
        callerKind: "key",
        keyId: company,
        personUserId: null,
        scopes: ["read", "write"],
        principals: [P.key(company), P.org(org.id)].sort(),
      });
      const personal = await key({ kind: "USER", createdByUserId: ben });
      const his = await stored(personal);
      expect(his).toMatchObject({
        callerKind: "human",
        keyId: personal,
        personUserId: ben,
        // Limited as the key is: it may read, and nothing else.
        scopes: ["read"],
        humanPresent: false,
      });
      expect(his?.principals).toContain(P.team(team));
      expect(
        await people.callerOfStored(org.id, { kind: "person", userId: ben }),
      ).toMatchObject({ personUserId: ben, keyId: null, humanPresent: false });
    });

    it("the stored key of an admin acts as a member, the admin named by his id does not", async () => {
      const id = await key({ kind: "USER", createdByUserId: cleo });
      const admins = P.productAdmins("examplelab", org.id);
      const stored = await people.callerOfStored(org.id, {
        kind: "key",
        keyId: id,
      });
      expect(stored?.principals).toContain(P.user(cleo));
      expect(stored?.principals).not.toContain(admins);
      expect(stored).toMatchObject({
        keyId: id,
        scopes: ["read"],
        context: { productRole: "user" },
      });
      expect(
        (await people.callerOfStored(org.id, { kind: "person", userId: cleo }))
          ?.principals,
      ).toContain(admins);
      // By an outside program or a Beyondles key she was a member too, and so is the job.
      const program = await people.callerOfStored(org.id, {
        kind: "member",
        userId: cleo,
        keyId: randomUUID(),
        scopes: ["read"],
      });
      expect(program).toMatchObject({ actsAsMember: true, scopes: ["read"] });
      expect(program?.principals).toContain(P.user(cleo));
      expect(program?.principals).not.toContain(admins);
    });

    it("is null for a dead key, a key of another organisation, and a key without its person", async () => {
      const stored = (keyId: string) =>
        people.callerOfStored(org.id, { kind: "key", keyId });
      const dead = [
        await key({ frozenAt: new Date() }),
        await key({ revokedAt: new Date() }),
        await key({ organisationId: other.id }),
        await key({ kind: "USER" }),
        await key({ kind: "USER", createdByUserId: randomUUID() }),
        randomUUID(),
      ];
      for (const id of dead) expect(await stored(id), id).toBeNull();
      world.people.set(ben, { gone: true });
      expect(
        await people.callerOfStored(org.id, { kind: "person", userId: ben }),
      ).toBeNull();
      expect(
        await stored(await key({ kind: "USER", createdByUserId: ben })),
      ).toBeNull();
    });

    it("is null for every key of an organisation that has this Lab no more", async () => {
      const ids = [
        await key(),
        await key({ kind: "USER", createdByUserId: ben }),
      ];
      const stored = (keyId: string) =>
        people.callerOfStored(org.id, { kind: "key", keyId });
      for (const id of ids) expect(await stored(id), id).not.toBeNull();
      world.released = false;
      platform.__clearAccessCacheForTests();
      __resetReleaseGateForTests();
      for (const id of ids) expect(await stored(id), id).toBeNull();
    });

    it("a personal key from before the person's sign-ins were ended is dead, one made after it works", async () => {
      const made = (minutesAgo: number) =>
        key({
          kind: "USER",
          createdByUserId: ben,
          createdAt: new Date(Date.now() - minutesAgo * 60_000),
        });
      const [before, after] = [await made(60), await made(1)];
      const stored = (keyId: string) =>
        people.callerOfStored(org.id, { kind: "key", keyId });
      expect(await stored(before)).toMatchObject({ personUserId: ben });
      world.people.set(ben, {
        ...world.people.get(ben),
        revokedAt: new Date(Date.now() - 30 * 60_000).toISOString(),
      });
      platform.__clearAccessCacheForTests();
      expect(await stored(before)).toBeNull();
      expect(await stored(after)).toMatchObject({ personUserId: ben });
    });

    it("throws when nobody can tell, and is never null then", async () => {
      const ids = [await key({ kind: "USER", createdByUserId: ben })];
      world.platform = "down";
      await expect(
        people.callerOfStored(org.id, { kind: "key", keyId: ids[0] }),
      ).rejects.toMatchObject({ name: "AccessUnavailableError" });
      await expect(
        people.callerOfStored(org.id, { kind: "person", userId: ben }),
      ).rejects.toMatchObject({ name: "AccessUnavailableError" });
    });
  });

  it("this Lab at work sees what stands on its own name, and no company things", async () => {
    const ofTheCompany = await add({ entries: [[`org:${org.id}`, "change"]] });
    const named = await add({
      entries: [[P.svc("examplelab", org.id), "change"]],
    });
    const caller = platform.ownJobCaller(org.id);
    const seen = await db.note.findMany({
      where: { AND: [whereAccess(org.id, caller, "see")] },
      select: { id: true },
    });
    expect(seen.map(({ id }) => id)).toEqual([named]);
    expect(
      await saveIfStill(caller, "note", named, "change", async (_, now) => now),
    ).toMatchObject({ level: "change" });
    await expect(
      saveIfStill(caller, "note", named, "own", async () => 1),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      saveIfStill(caller, "note", ofTheCompany, "see", async () => 1),
    ).rejects.toMatchObject(gone);
  });
});
