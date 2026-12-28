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

import type {
  Caller,
  CheckedPrincipal,
  LeavingStep,
} from "@/lib/platform-client/core/access-list";

import { signToken } from "../support/on-behalf";
import { APP, KEYS, accessWorld, setWorldEnv } from "./access-world";
import { companyKeyActor, seedThing } from "./actors";
import { testDatabaseUrl } from "./database-url";
import { dropOrg, seedOrg, type SeededOrg } from "./seed";

/**
 * A Lab with two groups of its own and a step of its own when a person leaves
 * (Dev #453, N2, N25, N26), through the real routes and on real rows. Only what
 * a Lab writes itself is a fixture: `lab-principals.ts`, `machine-groups.ts` and
 * the kind `lab_group` on the note. The wiring is the one of the template.
 *
 * `leads` have members. `readers` have members too, and a company key and a run
 * of the company carry it.
 */
const h = vi.hoisted(() => {
  const state = {
    token: null as string | null,
    /** Who is in a group, by its principal. */
    members: new Map<string, string[]>(),
    /** What the search hook was asked, and an answer a test puts in its place. */
    searched: [] as { type: string; caller: unknown }[],
    found: null as null | (() => { principal: string; label: string }[]),
    checked: 0,
    unavailable: false,
    /** Every call of the own step, and what a test makes it do. */
    steps: [] as string[],
    execute: null as null | (() => null | { code: string }),
    onlyOpenWork: null as string | null,
    /** Work of this Lab that somebody has to do. No thing, so it has no list. */
    workTable: "lab_groups_open_work",
    /** So far ahead the clock of this file is: the steps are counted per hour. */
    ahead: 0,
  };
  const now = Date.now;
  Date.now = () => now() + state.ahead;
  const names = { leads: "Leads", readers: "Readers" } as const;
  const groupOf = (name: string, organisationId: string) =>
    `group:examplelab:${name}:${organisationId}`;
  /** The groups of an organisation, by principal. */
  const groups = (organisationId: string) =>
    new Map(
      Object.entries(names).map(([name, label]) => [
        groupOf(name, organisationId),
        label as string,
      ]),
    );
  return { state, groupOf, groups };
});

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) =>
      /token/.test(name) && h.state.token !== null
        ? { name, value: h.state.token }
        : undefined,
  }),
  headers: async () => new Headers(),
}));
vi.mock("@/lib/access/machine-groups", () => ({
  GROUPS_WITHOUT_PERSON: ["readers"],
}));
vi.mock("@/lib/access/lab-principals", async () => {
  const { AccessUnavailableError } =
    await import("@/lib/platform-client/core/access-list");
  const { state, groups } = h;
  /**
   * THE PATTERN FOR A LAB. The platform may call each function again for a case
   * that is done. So `execute` writes two columns next to each row it moves: the
   * case, and to whom it went. `reinstate` takes back only what this case moved and
   * what is still where the case put it. Work that the successor gave to somebody
   * else since, or that another case moved, stays where it is.
   */
  const leaving: LeavingStep = {
    async inventory(tx, { organisationId, userId }) {
      state.steps.push("inventory");
      const rows = await tx.query(
        `SELECT 1 FROM ${state.workTable} WHERE organisation_id = $1 AND holder = $2`,
        [organisationId, userId],
      );
      return { open_work: rows.length };
    },
    async execute(tx, { caseId, organisationId, userId, successorUserId }) {
      state.steps.push("execute");
      await tx.query(
        `UPDATE ${state.workTable} SET holder = $3, left_case = $4, left_to = $3
          WHERE organisation_id = $1 AND holder = $2 RETURNING 1`,
        [organisationId, userId, successorUserId ?? "the place", caseId],
      );
      return state.execute === null ? null : state.execute();
    },
    async reinstate(tx, { caseId, organisationId, userId }) {
      state.steps.push("reinstate");
      await tx.query(
        `UPDATE ${state.workTable} SET holder = $2, left_case = NULL, left_to = NULL
          WHERE organisation_id = $1 AND left_case = $3 AND holder = left_to RETURNING 1`,
        [organisationId, userId, caseId],
      );
    },
  };
  return {
    ADMIN_LIKE_GROUPS: [],
    labPrincipals: ({
      organisationId,
      userId,
    }: {
      organisationId: string;
      userId: string;
    }) =>
      [...groups(organisationId).keys()].filter((group) =>
        state.members.get(group)?.includes(userId),
      ),
    membersOf: async (organisationId: string, principal: string) =>
      groups(organisationId).has(principal)
        ? (state.members.get(principal) ?? [])
        : null,
    labGroupLabels: async (
      organisationId: string,
      principals: readonly string[],
    ) =>
      new Map(
        [...groups(organisationId)].filter(([group]) =>
          principals.includes(group),
        ),
      ),
    checkLabGroups: async (caller: Caller, principals: readonly string[]) => {
      state.checked += 1;
      if (state.unavailable) throw new AccessUnavailableError();
      const known = groups(caller.organisationId);
      return new Map<string, CheckedPrincipal>(
        principals.map((one) => [
          one,
          known.has(one)
            ? { ok: true, label: known.get(one) as string }
            : { ok: false, code: "KIND_NOT_CHECKABLE" },
        ]),
      );
    },
    labGroups: async ({
      caller,
      q,
      type,
    }: {
      caller: Caller;
      q: string;
      type: string;
    }) => {
      state.searched.push({ type, caller });
      if (state.found !== null) return state.found();
      return [...groups(caller.organisationId)]
        .filter(([, label]) => label.toLowerCase().includes(q.toLowerCase()))
        .map(([principal, label]) => ({ principal, label }));
    },
    leaving,
    personHadAccess: async (_organisationId: string, userId: string) =>
      userId === state.onlyOpenWork,
  };
});
// The real registry file, with one kind more on the note.
vi.mock("@/lib/access/registry", async (original) => {
  const real = await original<typeof import("@/lib/access/registry")>();
  const { defineAccessRegistry } =
    await import("@/lib/platform-client/core/access-list");
  const { note, note_section } = real.accessRegistry.types;
  return {
    ...real,
    accessRegistry: defineAccessRegistry({
      productKey: real.accessRegistry.productKey,
      adminLikeGroups: real.accessRegistry.adminLikeGroups,
      groupsWithoutPerson: real.accessRegistry.groupsWithoutPerson,
      types: {
        note: { ...note!, allowed: { ...note!.allowed, lab_group: "change" } },
        note_section: note_section!,
      },
      companyKeys: real.accessRegistry.companyKeys,
    }),
  };
});

const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;
setWorldEnv();

const { db } = await import("@/lib/db");
const { hashApiKey } = await import("@/lib/api-keys");
const { closeWrites, forgetMaintenance, openWrites } =
  await import("@/lib/access/maintenance");
const { setAccessLoop } = await import("@/lib/access/loop");
const { openThing } = await import("@/lib/access/load");
const { withAccessTx } = await import("@/lib/access/executor");
const { askedAgain, peopleBehind, principalMay } =
  await import("@/lib/access/people");
const { deliverAccessEvents } =
  await import("@/lib/platform-client/core/access-list");
const { __clearAccessCacheForTests, callerOfPerson } =
  await import("@/lib/platform/access");
const { __clearGateCacheForTests } = await import("@/lib/platform-access");
const { __clearIntrospectionCacheForTests } = await import("@/lib/auth");
const { __resetOboDoorForTests } = await import("@/lib/tool-door/obo-door");
const { accessOutboxInput } = await import("@/server/access/outbox");
const access = await import("@/app/api/access/[...path]/route");
const offboarding =
  await import("@/app/api/platform/offboarding/[...path]/route");
const noteRoute = await import("@/app/api/v1/notes/[noteId]/route");

interface Answer {
  status: number;
  text: string;
  code: string | undefined;
  data: Record<string, unknown>;
}

describe.skipIf(!url)("a Lab with groups of its own", () => {
  const client = new Client({ connectionString: url });
  const [anna, ben, cem, admin] = [
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
  ];
  let org: SeededOrg;
  let other: SeededOrg;
  let leads: string;
  let readers: string;
  const world = accessWorld(() => org.id);

  const read = async (response: Response): Promise<Answer> => {
    const text = await response.text();
    const body = JSON.parse(text) as {
      data?: Record<string, unknown>;
      error?: { code: string };
    };
    return {
      status: response.status,
      text,
      code: body.error?.code,
      data: body.data ?? {},
    };
  };
  const at = (path: string) => ({
    params: Promise.resolve({ path: path.split("?")[0]!.split("/") }),
  });
  /** A page of this Lab in the browser of a person. */
  const as =
    (userId: string) =>
    async (
      method: "GET" | "POST" | "PUT",
      path: string,
      body?: unknown,
      headers: Record<string, string> = {},
    ) => {
      h.state.token = world.tokenOf(userId);
      return read(
        await access[method](
          new Request(`${APP}/api/access/${path}`, {
            method,
            headers: { "sec-fetch-site": "same-origin", ...headers },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
          at(path),
        ),
      );
    };
  const step = async (
    path: "inventory" | "execute" | "reinstate",
    body: object,
    key: string = KEYS.reassign,
  ) =>
    read(
      await offboarding.POST(
        new Request(`${APP}/api/platform/offboarding/${path}`, {
          method: "POST",
          headers: { "x-api-key": key },
          body: JSON.stringify(body),
        }),
        at(path),
      ),
    );
  const search = async (q: string, type?: string, userId = anna) => {
    const answer = await as(userId)(
      "GET",
      `people?q=${encodeURIComponent(q)}${type === undefined ? "" : `&type=${type}`}`,
    );
    const { results } = answer.data as {
      results?: { principal: string; kind: string; label: string }[];
    };
    return { ...answer, results: results ?? [] };
  };
  const note = (seed: Parameters<typeof seedThing>[2] = {}) =>
    seedThing(client, org, { ownerUserId: anna, ...seed });
  const row = (id: string) => db.note.findUniqueOrThrow({ where: { id } });
  const listOf = async (id: string) =>
    (await db.accessEntry.findMany({ where: { objectId: id } })).map(
      ({ principal, level }) => `${principal}=${level}`,
    );
  const share = async (id: string, principal: string, level = "see") =>
    as(anna)("PUT", `note/${id}`, {
      expectedVersion: (await row(id)).accessVersion,
      set: [{ principal, level }],
    });
  const levelFor = async (caller: Caller | null, id: string) =>
    (await withAccessTx((sql) => openThing(sql, caller as Caller, "note", id)))
      ?.level ?? null;
  /** Who has the work now that `userId` began. */
  const workOf = async (userId: string) =>
    (
      await client.query<{ holder: string }>(
        `SELECT holder FROM ${h.state.workTable} WHERE begun_by = $1`,
        [userId],
      )
    ).rows[0]?.holder;
  const giveWork = (userId: string) =>
    client.query(
      `INSERT INTO ${h.state.workTable} (organisation_id, begun_by, holder) VALUES ($1, $2, $2)`,
      [org.id, userId],
    );
  /** The Lab's own function: somebody gives his work to a colleague. */
  const passOn = (userId: string, to: string) =>
    client.query(
      `UPDATE ${h.state.workTable} SET holder = $2 WHERE begun_by = $1`,
      [userId, to],
    );

  beforeAll(async () => {
    await client.connect();
    await client.query(
      `CREATE TABLE IF NOT EXISTS ${h.state.workTable}
         (organisation_id text NOT NULL, begun_by text PRIMARY KEY, holder text NOT NULL, left_case text, left_to text)`,
    );
    org = await seedOrg(client);
    other = await seedOrg(client);
    leads = h.groupOf("leads", org.id);
    readers = h.groupOf("readers", org.id);
  });
  beforeEach(() => {
    world.people = new Map([
      [anna, {}],
      [ben, {}],
      [cem, {}],
      [admin, { admin: true }],
    ]);
    Object.assign(world, { platform: "ok", messages: [], events: [] });
    Object.assign(h.state, {
      members: new Map([[leads, [ben]]]),
      searched: [],
      found: null,
      checked: 0,
      unavailable: false,
      steps: [],
      execute: null,
      onlyOpenWork: null,
    });
    vi.stubGlobal("fetch", world.fetch);
    for (const method of ["warn", "log", "error"] as const)
      vi.spyOn(console, method).mockImplementation(() => undefined);
    __clearAccessCacheForTests();
    __clearGateCacheForTests();
    __clearIntrospectionCacheForTests();
    __resetOboDoorForTests();
    forgetMaintenance();
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    setAccessLoop(undefined);
    await client.query(`DELETE FROM ${h.state.workTable}`);
  });
  afterAll(async () => {
    await client.query(`DROP TABLE ${h.state.workTable}`);
    await dropOrg(client, org);
    await dropOrg(client, other);
    await client.end();
    await db.$disconnect();
  });

  describe("in the share dialog", () => {
    it("a group is found by its name, saved, shown with its name, and removed", async () => {
      const id = await note({ title: "Budget" });
      const found = await search("lead", "note");
      expect(found.results).toEqual([
        {
          principal: leads,
          kind: "lab_group",
          label: "Leads",
          noProductAccess: false,
        },
      ]);

      const saved = await share(id, leads);
      expect([saved.status, saved.code]).toEqual([200, undefined]);
      expect(await listOf(id)).toEqual([`${leads}=see`]);
      expect((await as(anna)("GET", `note/${id}`)).text).toContain('"Leads"');

      const removed = await as(anna)("PUT", `note/${id}`, {
        expectedVersion: (await row(id)).accessVersion,
        remove: [leads],
      });
      expect([removed.status, removed.code]).toEqual([200, undefined]);
      expect(await listOf(id)).toEqual([]);
    });

    it("who is in the group sees the note, and nobody else does", async () => {
      const id = await note({ entries: [[leads, "see"]] });
      const see = async (userId: string) =>
        levelFor(await callerOfPerson(org.id, userId), id);
      expect(await see(ben)).toBe("see");
      expect(await see(cem)).toBeNull();
      const hidden = await as(cem)("GET", `note/${id}`);
      const unknown = await as(cem)("GET", `note/${randomUUID()}`);
      expect(hidden.status).toBe(404);
      expect(hidden.text).toBe(unknown.text);
    });

    it("the hook gets the verified caller and the type, and is not asked where no group may stand", async () => {
      await search("lead", "note");
      expect(h.state.searched).toMatchObject([
        {
          type: "note",
          caller: { personUserId: anna, organisationId: org.id },
        },
      ]);
      h.state.searched = [];
      expect((await search("lead", "note_section")).results).toEqual([]);
      expect((await search("lead")).results).toEqual([]);
      expect(h.state.searched).toEqual([]);
    });

    it("a group of another organisation or product in the answer of the hook is left out", async () => {
      const foreign = [
        h.groupOf("leads", other.id),
        `group:hrlab:leads:${org.id}`,
        `user:${ben}`,
      ];
      h.state.found = () => [
        ...foreign.map((principal) => ({ principal, label: "Foreign" })),
        { principal: leads, label: "Leads" },
      ];
      const answer = await search("lead", "note");
      expect(answer.results.map(({ principal }) => principal)).toEqual([leads]);
      expect(answer.text).not.toMatch(/Foreign/);
    });

    it("a hook that fails is a 503 and no half list", async () => {
      h.state.found = () => {
        throw new Error(`secret of ${leads}`);
      };
      const answer = await search("lead", "note");
      expect(answer).toMatchObject({ status: 503, results: [] });
      expect(answer.text).not.toContain("secret");
    });

    it.each([
      ["of another organisation", () => h.groupOf("leads", other.id)],
      ["of another product", () => `group:hrlab:leads:${org.id}`],
      ["nobody knows", () => h.groupOf("ghosts", org.id)],
    ])(
      "a group %s is refused at saving, also when nobody searched",
      async (_name, principal) => {
        const id = await note();
        const answer = await share(id, principal());
        expect(answer.status).toBeGreaterThanOrEqual(400);
        expect(answer.status).toBeLessThan(500);
        expect(h.state.searched).toEqual([]);
        expect(await listOf(id)).toEqual([]);
        expect((await row(id)).accessKeys).toEqual([`user:${anna}=own`]);
      },
    );

    it("when nobody can tell about the group nothing is saved", async () => {
      const id = await note();
      h.state.unavailable = true;
      expect((await share(id, leads)).status).toBe(503);
      expect(h.state.checked).toBeGreaterThan(0);
      expect(await listOf(id)).toEqual([]);
    });

    it("who may not change the list cannot put a group on it", async () => {
      const id = await note({ entries: [[`user:${cem}`, "see"]] });
      const answer = await as(cem)("PUT", `note/${id}`, {
        expectedVersion: 1,
        set: [{ principal: leads, level: "change" }],
      });
      expect(answer.status).toBe(403);
      expect(await listOf(id)).toEqual([`user:${cem}=see`]);
    });
  });

  describe("who is in a group", () => {
    it("hears what happens to a thing the group manages: the messages know the members too", async () => {
      const id = await note({
        ownerUserId: null,
        managedBy: leads,
        entries: [[`user:${anna}`, "change"]],
      });
      const { status } = await as(anna)("POST", `note/${id}/trash`, {
        expectedVersion: 1,
      });
      expect(status).toBe(200);
      await deliverAccessEvents(accessOutboxInput());
      expect(world.messages).toMatchObject([
        { userId: ben, type: "examplelab.access.trashed" },
      ]);
    });

    it("is known to a job that asks who stands behind the list", async () => {
      const id = await note({ entries: [[leads, "see"]] });
      const { userIds, complete } = await peopleBehind({
        ref: { type: "note", id, organisationId: org.id },
        min: "see",
      });
      expect([...userIds].sort()).toEqual([anna, ben].sort());
      expect(complete).toBe(true);
    });
  });

  describe("machines without a person", () => {
    it("a company key reads what the readers read, and changes nothing", async () => {
      const [forReaders, forLeads, alone] = [
        await note({ entries: [[readers, "see"]] }),
        await note({ entries: [[leads, "change"]] }),
        await note(),
      ];
      const plain = `examplelab_${"k".repeat(43)}`;
      const { id: keyId } = await db.apiKey.create({
        data: {
          organisationId: org.id,
          name: "k",
          keyHash: hashApiKey(plain),
          kind: "WORKER",
          scopes: ["read", "write"],
          // A key that names nobody is a stop of its own in every departure below.
          createdByUserId: admin,
        },
      });
      const call = async (method: "GET" | "PATCH", noteId: string) =>
        read(
          await noteRoute[method](
            new Request(`${APP}/api/v1/notes/${noteId}`, {
              method,
              headers: { "x-api-key": plain },
              ...(method === "GET"
                ? {}
                : { body: JSON.stringify({ title: "Mine" }) }),
            }),
            { params: Promise.resolve({ noteId }) },
          ),
        );
      expect((await call("GET", forReaders)).status).toBe(200);
      expect((await call("PATCH", forReaders)).status).toBe(403);
      const unknown = await call("GET", randomUUID());
      for (const id of [forLeads, alone]) {
        const answer = await call("GET", id);
        expect(answer.status).toBe(404);
        expect(answer.text).toBe(unknown.text);
      }

      // A job that asks about the key, and the question after a slow call, know the same.
      const may = (id: string) =>
        principalMay({
          principal: `key:${keyId}`,
          ref: { type: "note", id, organisationId: org.id },
          min: "see",
        });
      expect(await may(forReaders)).toBe("yes");
      expect(await may(forLeads)).toBe("no");
      const { caller } = companyKeyActor(org.id, keyId);
      expect((await askedAgain(caller, false))?.principals).toEqual(
        caller.principals,
      );
    });

    it("the group is always the one of the machine's own organisation", async () => {
      const id = await note({ entries: [[readers, "see"]] });
      const own = companyKeyActor(org.id).caller;
      const foreign = companyKeyActor(other.id).caller;
      expect(own.principals).toContain(readers);
      expect(foreign.principals).toContain(h.groupOf("readers", other.id));
      expect(foreign.principals).not.toContain(readers);
      expect(await levelFor(own, id)).toBe("see");
      expect(await levelFor(foreign, id)).toBeNull();
    });
  });

  describe("a person leaves", () => {
    beforeEach(() => {
      h.state.ahead += 3_600_000;
    });
    const caseOf = (userId: string) => ({
      caseId: randomUUID(),
      organisationId: org.id,
      userId,
    });
    const listed = (ids: object) =>
      step("inventory", { ...ids, adminUserId: admin, ordinaryMember: true });
    async function leaver() {
      const userId = randomUUID();
      world.people.set(userId, { gone: true });
      await giveWork(userId);
      const shared = await note({
        ownerUserId: userId,
        entries: [[`user:${cem}`, "see"]],
      });
      return { userId, shared, ids: caseOf(userId) };
    }

    it("his open work is counted, goes to the successor, and comes back with him", async () => {
      const { userId, shared, ids } = await leaver();
      const inventory = await listed(ids);
      expect(inventory.data).toMatchObject({
        stops: [{ kind: "open_work", count: 1 }],
      });
      const done = await step("execute", { ...ids, successorUserId: ben });
      expect([done.status, done.code]).toEqual([200, undefined]);
      expect(await workOf(userId)).toBe(ben);
      expect((await row(shared)).ownerUserId).toBe(ben);
      expect((await step("reinstate", ids)).status).toBe(200);
      expect(await workOf(userId)).toBe(userId);
      expect(h.state.steps).toEqual(["inventory", "execute", "reinstate"]);
    });

    it("each function runs again for a case that is done, and reaches the same end", async () => {
      const { userId, ids } = await leaver();
      await listed(ids);
      const execute = (successorUserId: string | null) =>
        step("execute", { ...ids, successorUserId });
      // Without a successor in a later call, nothing is taken from the first one.
      for (const to of [ben, ben, null]) {
        expect((await execute(to)).status).toBe(200);
        expect(await workOf(userId)).toBe(ben);
      }
      for (let run = 0; run < 2; run += 1) {
        expect((await step("reinstate", ids)).status).toBe(200);
        expect(await workOf(userId)).toBe(userId);
      }
      // Back at work he passes it on. The call that comes a third time takes nothing back.
      await passOn(userId, cem);
      expect((await step("reinstate", ids)).status).toBe(200);
      expect(await workOf(userId)).toBe(cem);
      expect(h.state.steps.filter((one) => one === "execute")).toHaveLength(3);
      expect(h.state.steps.filter((one) => one === "reinstate")).toHaveLength(
        3,
      );
    });

    it("work that was passed on since stays where it is when he comes back", async () => {
      const { userId, ids } = await leaver();
      await listed(ids);
      await step("execute", { ...ids, successorUserId: ben });
      await passOn(userId, cem);
      expect((await step("reinstate", ids)).status).toBe(200);
      expect(await workOf(userId)).toBe(cem);
    });

    it("what another case moved is not taken back by this one", async () => {
      const { userId, ids } = await leaver();
      await listed(ids);
      await step("execute", { ...ids, successorUserId: ben });
      const second = caseOf(ben);
      world.people.set(ben, { gone: true });
      await listed(second);
      const moved = await step("execute", { ...second, successorUserId: cem });
      expect(moved.status).toBe(200);
      expect(await workOf(userId)).toBe(cem);
      expect((await step("reinstate", ids)).status).toBe(200);
      expect(await workOf(userId)).toBe(cem);
      expect((await step("reinstate", second)).status).toBe(200);
      expect(await workOf(userId)).toBe(ben);
    });

    it("the admin hears how many people a shared thing reaches through a group, and no title he may not see", async () => {
      const { userId, ids } = await leaver();
      h.state.members.set(leads, [ben, cem, userId]);
      const id = await note({
        ownerUserId: userId,
        title: "Secret title",
        entries: [[leads, "see"]],
      });
      const answer = await listed(ids);
      const { shared } = answer.data as {
        shared: { ref: { id: string }; people: number; title: string | null }[];
      };
      expect(shared.find(({ ref }) => ref.id === id)).toMatchObject({
        people: 2,
        title: null,
      });
      expect(answer.text).not.toContain("Secret");
    });

    it("the step throws: nothing is handed over, and the next try completes", async () => {
      const { userId, shared, ids } = await leaver();
      await listed(ids);
      h.state.execute = () => {
        throw new Error("the title of a secret note");
      };
      const failed = await step("execute", { ...ids, successorUserId: ben });
      expect(failed.status).toBe(503);
      expect(failed.text).not.toContain("secret");
      expect((await row(shared)).ownerUserId).toBe(userId);
      expect(await workOf(userId)).toBe(userId);

      h.state.execute = null;
      const again = await step("execute", { ...ids, successorUserId: ben });
      expect(again.status).toBe(200);
      expect((await row(shared)).ownerUserId).toBe(ben);
      expect(await workOf(userId)).toBe(ben);
    });

    it("the step refuses with its code: 409, and what it wrote is undone", async () => {
      const { userId, shared, ids } = await leaver();
      await listed(ids);
      h.state.execute = () => ({ code: "LAST_LEAD" });
      expect(
        await step("execute", { ...ids, successorUserId: ben }),
      ).toMatchObject({ status: 409, code: "LAST_LEAD" });
      expect((await row(shared)).ownerUserId).toBe(userId);
      expect(await workOf(userId)).toBe(userId);
    });

    it("who owns nothing and has only open work gets his case all the same", async () => {
      const userId = randomUUID();
      world.people.set(userId, { gone: true });
      expect((await listed(caseOf(userId))).data).toMatchObject({
        personHadAccess: false,
      });
      h.state.onlyOpenWork = userId;
      expect((await listed(caseOf(userId))).data).toMatchObject({
        personHadAccess: true,
      });
    });

    it("the step is not reached without the platform's key, nor while the writes are closed", async () => {
      const { userId, ids } = await leaver();
      const body = { ...ids, successorUserId: ben };
      expect((await step("execute", body, "wrong")).status).toBe(401);
      await closeWrites(org.id, { wait: async () => undefined });
      forgetMaintenance();
      try {
        for (const path of ["inventory", "execute", "reinstate"] as const)
          expect(await step(path, body), path).toMatchObject({
            status: 503,
            code: "MAINTENANCE",
          });
      } finally {
        await openWrites(org.id);
      }
      expect(h.state.steps).toEqual([]);
      expect(await workOf(userId)).toBe(userId);
    });
  });

  it("a program and a chat never search the groups", async () => {
    const chat = signToken({
      aud: "examplelab",
      org: org.id,
      typ: "beyondles-obo-via+jwt",
      sub: anna,
      role: "member",
      scp: ["examplelab:read"],
      extra: { via: { kind: "agent", id: "a" }, run: "r" },
    });
    for (const headers of [
      { "x-api-key": `examplelab_${"k".repeat(43)}` },
      { authorization: `Bearer ${chat}` },
    ] as Record<string, string>[]) {
      const answer = await as(anna)(
        "GET",
        "people?q=lead&type=note",
        undefined,
        headers,
      );
      expect(answer).toMatchObject({ status: 403, code: "HUMAN_ONLY" });
      expect(answer.text).not.toContain("Leads");
    }
    expect(h.state.searched).toEqual([]);
  });
});
