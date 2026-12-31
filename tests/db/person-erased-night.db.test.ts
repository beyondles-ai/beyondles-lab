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

import type { BrainFollower } from "@/lib/access/brain-marks";
import {
  eraseByNight,
  type SqlExecutor,
  type ThingRef,
} from "@/lib/platform-client/core/access-list";

import { seedThing, type ThingSeed } from "./actors";
import { testDatabaseUrl } from "./database-url";
import { dropOrg, seedOrg, seedUse, type SeededOrg } from "./seed";

/**
 * What the deletion of a person says about the things it could not finish (Dev
 * #453, contract 18.1, 24z.18): a private outside account that has to wait for
 * the night, and a text The Brain still holds. On real rows with the real rule;
 * The Brain and the token door are a fake `fetch`.
 */
vi.mock("server-only", () => ({}));
vi.mock("@/lib/access/registry", async (original) => {
  const real = await original<typeof import("@/lib/access/registry")>();
  const types = Object.fromEntries(
    Object.entries(real.accessRegistry.types).map(([name, type]) => [
      name,
      { ...type },
    ]),
  );
  return { ...real, accessRegistry: { ...real.accessRegistry, types } };
});

const url = testDatabaseUrl();
if (url) process.env.DATABASE_URL = url;

const { db } = await import("@/lib/db");
const { brainFollowers } = await import("@/lib/access/hooks");
const { withAccessTx } = await import("@/lib/access/executor");
const { PrivateAccountError, neverShared, privateAccountsOf } =
  await import("@/lib/access/hand-over");
const { closeWrites, forgetMaintenance, openWrites } =
  await import("@/lib/access/maintenance");
const { accessRegistry } = await import("@/lib/access/registry");
const { resetBrainClientForTests } = await import("@/lib/platform/memory");
const { accessPurgeJob } = await import("@/server/jobs/access-purge");
const { deletePerson, PERSON_EXECUTORS } =
  await import("@/server/services/platform-delete-member");

/** What the tests change on a type. Only this file's copy of the registry. */
type Declared = {
  -readonly [
    Key in keyof (typeof accessRegistry.types)["note"]
  ]: (typeof accessRegistry.types)["note"][Key];
};
const types = accessRegistry.types as unknown as Record<
  "note" | "note_section",
  Declared
>;
const typesAsDeclared = {
  note: { ...types.note },
  note_section: { ...types.note_section },
};
const followers = brainFollowers as Record<string, BrainFollower>;
const followersAsDeclared = { ...followers };

const DAY = 86_400_000;
const TITLE = "A title nobody may read";

describe.skipIf(!url)("a person is erased, and something has to wait", () => {
  const client = new Client({ connectionString: url });
  const colleague = randomUUID();
  let org: SeededOrg;
  let leaver: string;
  let successor: string;

  beforeAll(async () => {
    await client.connect();
  });
  beforeEach(async () => {
    for (const method of ["info", "warn", "error"] as const)
      vi.spyOn(console, method).mockImplementation(() => undefined);
    org = await seedOrg(client);
    leaver = randomUUID();
    successor = randomUUID();
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    forgetMaintenance();
    for (const name of ["note", "note_section"] as const) {
      for (const key of Object.keys(types[name]))
        delete (types[name] as never)[key];
      Object.assign(types[name], typesAsDeclared[name]);
    }
    for (const name of Object.keys(followers)) delete followers[name];
    Object.assign(followers, followersAsDeclared);
    await client.query(`DELETE FROM brain_marks WHERE organisation_id = $1`, [
      org.id,
    ]);
    await dropOrg(client, org);
  });
  afterAll(async () => {
    await client.end();
    await db.$disconnect();
  });

  const mine = (seed: ThingSeed = {}) =>
    seedThing(client, org, { ownerUserId: leaver, title: TITLE, ...seed });
  const erase = () => deletePerson(org.id, leaver, successor, randomUUID());
  type State = {
    owner: string | null;
    deleted: Date | null;
    locked: Date | null;
    due: Date | null;
  };
  /** `undefined` = the row is gone. */
  const stateOf = async (id: string): Promise<State | undefined> =>
    (
      await client.query<State>(
        ["notes", "note_sections"]
          .map(
            (table) =>
              `SELECT "ownerUserId" AS owner, "deletedAt" AS deleted, "lockedAt" AS locked, "purgeAfter" AS due FROM ${table} WHERE id = $1`,
          )
          .join(" UNION ALL "),
        [id],
      )
    ).rows[0];
  const facts =
    (
      about: (id: string) => {
        holdsOutsiderData?: boolean;
        hasScheduled?: boolean;
        personal?: boolean;
      },
    ) =>
    async (_sql: SqlExecutor, ids: readonly string[]) =>
      new Map(
        ids.map((id) => [
          id,
          { holdsOutsiderData: false, hasScheduled: false, ...about(id) },
        ]),
      );
  /** These are his own outside accounts, and these hold data of outsiders. */
  const say = (
    accounts: readonly string[],
    outsiders: readonly string[] = [],
  ) => {
    const about = facts((id) => ({
      personal: accounts.includes(id),
      holdsOutsiderData: outsiders.includes(id),
    }));
    types.note.offboardingFacts = about;
    types.note_section.offboardingFacts = about;
  };
  /** A colleague's note works with it: that has to stay (contract 24z.39). */
  const othersUse = async (type: "note" | "note_section", id: string) =>
    seedUse(client, org, type, [id], {
      type: "note",
      id: await seedThing(client, org, { ownerUserId: colleague }),
    });
  const sharedOnce = (id: string) =>
    client.query(`UPDATE notes SET "firstSharedAt" = now() WHERE id = $1`, [
      id,
    ]);
  const filler = (count: number) =>
    client.query(
      `INSERT INTO notes (id, "organisationId", title, body, "ownerUserId", "createdBy", "accessKeys", "updatedAt")
       SELECT gen_random_uuid()::text, $1, 'Many', '', $2, $2, ARRAY['user:' || $2], now() FROM generate_series(1, $3::int)`,
      [org.id, leaver, count],
    );
  const dayOf = (date: Date | null | undefined) =>
    date?.toISOString().slice(0, 10);
  /** The nightly job, so many days from now. */
  const nightAfter = (days: number) =>
    accessPurgeJob(new Date(Date.now() + days * DAY));
  /** An account the package refuses to erase at once, in the trash and without a date. */
  const thrownAway = async () => {
    const account = await mine({
      deletedAt: new Date(Date.now() - DAY),
      deletedBy: colleague,
    });
    await sharedOnce(account);
    return account;
  };

  describe("his own outside account that cannot go at once", () => {
    it("a private account a colleague's program threw into the trash gets a date and is gone after 31 days", async () => {
      const account = await thrownAway();
      say([account]);
      expect((await stateOf(account))?.due).toBeNull();
      const answer = await erase();
      expect(answer.ok).toBe(false);
      const after = await stateOf(account);
      expect(after).toMatchObject({ owner: leaver, due: expect.any(Date) });
      const days = (after!.due!.getTime() - Date.now()) / DAY;
      expect(days).toBeGreaterThan(29.9);
      expect(days).toBeLessThanOrEqual(30);
      expect(answer.failures.join()).toContain(
        `the nightly job erases it after ${dayOf(after!.due)}`,
      );
      await nightAfter(29);
      expect(await stateOf(account)).toBeDefined();
      await nightAfter(31);
      expect(await stateOf(account)).toBeUndefined();
      expect((await erase()).ok).toBe(true);
    });

    it("the second run within the 30 days does not move the date", async () => {
      const account = await thrownAway();
      say([account]);
      await erase();
      const due = new Date(Date.now() + 12 * DAY);
      await client.query(`UPDATE notes SET "purgeAfter" = $2 WHERE id = $1`, [
        account,
        due,
      ]);
      const again = await erase();
      expect(again.ok).toBe(false);
      expect((await stateOf(account))?.due).toEqual(due);
      expect(again.failures.join()).toContain(`erases it after ${dayOf(due)}`);
    });

    it("one that is still at work goes into the trash with its date, for nobody to use", async () => {
      const account = await mine();
      await sharedOnce(account);
      say([account]);
      expect((await erase()).ok).toBe(false);
      expect(await stateOf(account)).toMatchObject({
        owner: leaver,
        deleted: expect.any(Date),
        due: expect.any(Date),
      });
    });

    it.each([false, true])(
      "beside more than 200 other things it gets its date too (with a step outside: %s)",
      async (withOutside) => {
        const account = await thrownAway();
        say([account]);
        const ran: string[] = [];
        if (withOutside) {
          types.note.retention = "deletable";
          types.note.outsideErase = {
            begin: async () => undefined,
            run: async ({ id }) => {
              ran.push(id);
              return "done";
            },
          };
        }
        await filler(201);
        const answer = await erase();
        expect(answer.ok).toBe(false);
        const due = (await stateOf(account))?.due;
        expect(due).toBeInstanceOf(Date);
        expect(answer.failures.join()).toContain(
          `erases it after ${dayOf(due)}`,
        );
        expect(ran).not.toContain(account);
      },
      60_000,
    );

    it("an account the person shared himself gets no date and goes to the successor", async () => {
      const account = await mine({ entries: [[`user:${colleague}`, "see"]] });
      say([account]);
      expect((await erase()).failures).toEqual([]);
      expect(await stateOf(account)).toEqual({
        owner: successor,
        deleted: null,
        locked: null,
        due: null,
      });
    });

    it("an account at work in a shared container goes to the successor and gets no date", async () => {
      const note = await mine({ entries: [[`user:${colleague}`, "see"]] });
      const account = await mine({ noteId: note, inherits: true });
      say([account]);
      expect((await erase()).failures).toEqual([]);
      for (const id of [note, account])
        expect(await stateOf(id)).toEqual({
          owner: successor,
          deleted: null,
          locked: null,
          due: null,
        });
    });

    it("one with a date and one that can have none: each is said, and neither is named or counted", async () => {
      const dated = await thrownAway();
      const holder = await mine();
      // His own, so it is no part of the account itself: it goes to the successor one day.
      const part = await mine({ noteId: holder, inherits: true });
      say([dated, holder]);
      await othersUse("note_section", part);
      const answer = await erase();
      expect(answer.ok).toBe(false);
      const due = (await stateOf(dated))?.due;
      expect(answer.failures.join()).toContain(`after ${dayOf(due)}`);
      expect(answer.failures.join()).toContain("can be given no date");
      expect(await stateOf(holder)).toEqual({
        owner: leaver,
        deleted: null,
        locked: null,
        due: null,
      });
      const said = JSON.stringify(answer);
      for (const secret of [TITLE, dated, holder, part])
        expect(said).not.toContain(secret);
    });

    it("beside something that has to wait for the night, both get their dates in the same run", async () => {
      const account = await thrownAway();
      const unknown = await mine();
      await client.query(
        `UPDATE notes SET "privateHistory" = 'unknown' WHERE id = $1`,
        [unknown],
      );
      say([account]);
      const answer = await erase();
      expect(answer.ok).toBe(false);
      const said = answer.failures.join();
      expect(said).toContain("1 private thing of the person waits");
      expect(said).toContain("an outside account of the person waits as well");
      for (const id of [account, unknown])
        expect((await stateOf(id))?.due).toBeInstanceOf(Date);
      await nightAfter(31);
      for (const id of [account, unknown])
        expect(await stateOf(id)).toBeUndefined();
      expect((await erase()).failures).toEqual([]);
    });

    // Decided by the company owner on 29 Dec 2026 (contract 24z.39).
    it("data of outsiders in a part that names nobody keeps nothing: the account goes at once, and also by night", async () => {
      const holding = async (seed: ThingSeed = {}) => {
        const account = await mine(seed);
        const part = await mine({
          noteId: account,
          ownerUserId: null,
          inherits: true,
        });
        say([account], [part]);
        return [account, part];
      };
      const byNight = await holding({
        deletedAt: new Date(Date.now() - 31 * DAY),
        purgeAfter: new Date(Date.now() - DAY),
      });
      await nightAfter(0);
      for (const id of byNight) expect(await stateOf(id)).toBeUndefined();
      const atOnce = await holding();
      expect((await erase()).failures).toEqual([]);
      for (const id of atOnce) expect(await stateOf(id)).toBeUndefined();
    });

    describe("with a part that names nobody and that others work with", () => {
      /** The part is the account itself: it has no owner of its own. */
      const holding = async () => {
        const account = await mine();
        const part = await mine({
          noteId: account,
          ownerUserId: null,
          inherits: true,
        });
        say([account]);
        await othersUse("note_section", part);
        return { account, part };
      };

      it("the deletion is refused, and no date is given or named", async () => {
        const { account, part } = await holding();
        for (let run = 0; run < 2; run += 1) {
          const answer = await erase();
          expect(answer.ok).toBe(false);
          const said = answer.failures.join();
          expect(said).toContain("PRIVATE_ACCOUNT_MUST_KEEP");
          expect(said).toContain("can be given no date");
          expect(said).not.toContain("the nightly job erases it");
          expect(await stateOf(account)).toEqual({
            owner: leaver,
            deleted: null,
            locked: null,
            due: null,
          });
          expect(await stateOf(part)).toBeDefined();
          for (const secret of [TITLE, account, part])
            expect(JSON.stringify(answer)).not.toContain(secret);
        }
        await nightAfter(31);
        expect(await stateOf(account)).toBeDefined();
        expect(await stateOf(part)).toBeDefined();
      });

      it.each(["the account", "its part"] as const)(
        "attack: %s was shared once, and that hides the reason: no date either",
        async (what) => {
          const { account, part } = await holding();
          if (what === "the account") await sharedOnce(account);
          else
            await client.query(
              `UPDATE note_sections SET "firstSharedAt" = now() WHERE id = $1`,
              [part],
            );
          const answer = await erase();
          expect(answer.ok).toBe(false);
          expect(answer.failures.join()).toContain("can be given no date");
          // The question left nothing behind.
          expect(await stateOf(account)).toEqual({
            owner: leaver,
            deleted: null,
            locked: null,
            due: null,
          });
        },
      );
    });

    it("the named day is the latest one: an account from a note that was shared once goes with the second run", async () => {
      const note = await mine();
      await sharedOnce(note);
      const account = await mine({ noteId: note, inherits: true });
      say([account]);
      const first = await erase();
      expect(first.ok).toBe(false);
      expect(first.failures.join()).toContain("PRIVATE_ACCOUNT_WAS_SHARED");
      const waiting = await stateOf(account);
      expect(waiting).toMatchObject({
        owner: leaver,
        deleted: expect.any(Date),
        due: expect.any(Date),
      });
      expect(first.failures.join()).toContain(
        `erases it after ${dayOf(waiting!.due)}`,
      );
      // Nobody works with it any more, so the note around it says nothing (contract 24z.18 c).
      expect((await erase()).failures).toEqual([]);
      expect(await stateOf(account)).toBeUndefined();
      expect((await stateOf(note))?.owner).toBe(successor);
    });

    describe("the hand-over and the shared package judge alike", () => {
      /** What `eraseByNight` would answer, without leaving anything behind. */
      const nightWould = async (ref: ThingRef) => {
        let answer: { purgeAfter: Date } | null = null;
        await withAccessTx(async (sql) => {
          answer = await eraseByNight(sql, accessRegistry, {
            ref,
            userId: leaver,
          });
          throw new Error("taken back");
        }).catch((error: Error) => {
          if (error.message !== "taken back") throw error;
        });
        return answer;
      };
      const named = async () =>
        (
          await withAccessTx((sql) =>
            privateAccountsOf(sql, { organisationId: org.id, userId: leaver }),
          )
        ).map(({ id }) => id);

      it("a locked account in a shared container: private for both, and erased at once", async () => {
        const note = await mine({ entries: [[`user:${colleague}`, "see"]] });
        const account = await mine({
          noteId: note,
          inherits: true,
          lockedAt: new Date(),
          purgeAfter: new Date(Date.now() + 30 * DAY),
        });
        say([account]);
        const ref = {
          type: "note_section",
          id: account,
          organisationId: org.id,
        };
        expect(await named()).toEqual([account]);
        expect(
          await withAccessTx((sql) =>
            neverShared(sql, {
              organisationId: org.id,
              type: "note_section",
              userId: leaver,
            }),
          ),
        ).toEqual([account]);
        expect(await nightWould(ref)).not.toBeNull();
        expect((await erase()).failures).toEqual([]);
        expect(await stateOf(account)).toBeUndefined();
        expect((await stateOf(note))?.owner).toBe(successor);
      });

      it.each([
        ["its own list", true],
        ["the container at work", false],
        ["the container of somebody else", false],
      ] as const)(
        "somebody else reaches it through %s: private for neither",
        async (_name, own) => {
          const see: ThingSeed["entries"] = [[`user:${colleague}`, "see"]];
          const note = await mine({
            ...(own ? {} : { entries: see }),
            ...(_name.endsWith("else") ? { ownerUserId: colleague } : {}),
          });
          const account = await mine({
            noteId: note,
            inherits: true,
            ...(own ? { entries: see } : {}),
          });
          say([account]);
          expect(await named()).toEqual([]);
          expect(
            await nightWould({
              type: "note_section",
              id: account,
              organisationId: org.id,
            }),
          ).toBeNull();
        },
      );
    });

    it("attack: giving the date fails for one of two: not done, it is said, the other has its date, the next run sets both", async () => {
      const [first, second] = [await mine(), await mine()].sort();
      for (const id of [first!, second!]) await sharedOnce(id);
      say([first!, second!]);
      const { hooks } = types.note;
      types.note.hooks = {
        ...hooks,
        onHidden: async (sql, ref, by) => {
          if (ref.id === first) throw new Error(`secret ${TITLE}`);
          await hooks?.onHidden?.(sql, ref, by);
        },
      };
      const answer = await erase();
      expect(answer.ok).toBe(false);
      expect(answer.failures.join()).toContain("could not be given a date");
      expect(JSON.stringify(answer)).not.toContain(TITLE);
      expect(await stateOf(first!)).toMatchObject({ deleted: null, due: null });
      expect((await stateOf(second!))?.due).toBeInstanceOf(Date);
      types.note.hooks = hooks;
      expect((await erase()).ok).toBe(false);
      expect((await stateOf(first!))?.due).toBeInstanceOf(Date);
    });

    it("attack: the writes close before the date is given: nothing is written", async () => {
      const account = await thrownAway();
      say([account]);
      vi.spyOn(PERSON_EXECUTORS, "notes_private").mockImplementationOnce(
        async () => {
          await closeWrites(org.id, { wait: async () => undefined });
          throw new PrivateAccountError("PRIVATE_ACCOUNT_WAS_SHARED");
        },
      );
      const answer = await erase();
      expect(answer.ok).toBe(false);
      expect(answer.failures.join()).toContain("could not be given a date");
      expect((await stateOf(account))?.due).toBeNull();
      // It waits: that is said, and no line calls it a failure.
      expect(answer.failures.join()).toContain("changes are paused");
      expect(
        vi.mocked(console.error).mock.calls.map((call) => String(call[0])),
      ).not.toContainEqual(expect.stringContaining("account-date=failed"));
      await openWrites(org.id);
      await erase();
      expect((await stateOf(account))?.due).toBeInstanceOf(Date);
    });

    it("a deletion that fails for another reason gives no date and hides nothing", async () => {
      const account = await mine();
      say([account]);
      vi.spyOn(PERSON_EXECUTORS, "api_keys_worker").mockRejectedValueOnce(
        new Error("the last line fails"),
      );
      const answer = await erase();
      expect(answer.items[0]?.detail).toBe(
        "transaction rolled back, nothing was erased",
      );
      expect(await stateOf(account)).toMatchObject({
        owner: leaver,
        deleted: null,
        due: null,
      });
    });
  });

  describe("what The Brain still holds", () => {
    type Body = {
      sourceRef?: string;
      sourceRefPrefix?: string;
      reason?: string;
    };
    /** `there`: had the Lab still the row of `watched` when this was asked? */
    let forgets: (Body & { there: boolean })[];
    let watched: string;
    let says: (body: Body, there: boolean) => object | number;

    beforeEach(() => {
      resetBrainClientForTests();
      vi.stubEnv("BRAIN_API_URL", "https://brain-api.test");
      vi.stubEnv("PLATFORM_API_URL", "https://platform.test");
      vi.stubEnv("PLATFORM_API_KEY", "lab-service-key");
      forgets = [];
      says = () => ({ deleted: 1 });
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          if (String(input).endsWith("/api/on-behalf/token"))
            return Response.json({
              success: true,
              data: {
                token: "obo",
                expiresAt: new Date(Date.now() + 300_000).toISOString(),
              },
            });
          const body = JSON.parse(String(init?.body)) as Body;
          const there = (await stateOf(watched)) !== undefined;
          forgets.push({ ...body, there });
          const answer = says(body, there);
          return typeof answer === "number"
            ? Response.json(
                { success: false, error: { code: "DOWN", message: "DOWN" } },
                { status: answer },
              )
            : Response.json({ success: true, data: answer });
        }),
      );
    });

    const underPrefix = (of: (id: string) => string[]) => {
      const asked: unknown[] = [];
      followers.note = {
        ...followers.note!,
        prefixesOf: async (_sql, { ref, target }) => {
          if (ref.id === watched) asked.push(target);
          return of(ref.id);
        },
      };
      return asked;
    };

    it("what lies under a prefix goes with the person, before his rows go", async () => {
      watched = await mine();
      const shared = await mine({ entries: [[`user:${colleague}`, "see"]] });
      const asked = underPrefix((id) => [`note:${id}#`]);
      expect((await erase()).failures).toEqual([]);
      const before = forgets.filter(({ there }) => there);
      expect(before).toContainEqual({
        source: "examplelab",
        sourceRefPrefix: `note:${watched}#`,
        reason: "source_forbids",
        there: true,
      });
      expect(new Set(asked)).toEqual(new Set([null]));
      expect(JSON.stringify(before)).not.toContain(shared);
      expect(await stateOf(watched)).toBeUndefined();
    });

    it("what goes to the successor keeps what The Brain knows of it until it has moved", async () => {
      watched = await mine();
      const kept = await mine();
      await othersUse("note", kept);
      expect((await erase()).failures).toEqual([]);
      expect((await stateOf(kept))?.owner).toBe(successor);
      const before = forgets.filter(({ there }) => there);
      expect(before.map(({ sourceRef }) => sourceRef)).toEqual([
        `note:${watched}`,
      ]);
    });

    it("The Brain is down, and something cannot be proven private: its 30 days start all the same", async () => {
      watched = await mine();
      const unknown = await mine();
      await client.query(
        `UPDATE notes SET "privateHistory" = 'unknown' WHERE id = $1`,
        [unknown],
      );
      says = () => 503;
      const answer = await erase();
      expect(answer.ok).toBe(false);
      expect(answer.failures.join()).toContain(
        "1 private thing of the person waits",
      );
      expect((await stateOf(unknown))?.due).toBeInstanceOf(Date);
      // What is not erased yet is not forgotten yet either.
      expect(JSON.stringify(forgets)).not.toContain(watched);
      expect((await stateOf(watched))?.owner).toBe(leaver);
    });

    it("attack: a prefix that reaches a neighbour: nothing is sent, nothing is erased, and it is failed", async () => {
      watched = await mine();
      underPrefix(() => ["note:"]);
      const answer = await erase();
      expect(answer.ok).toBe(false);
      expect(answer.failures.join()).toContain("BAD_PREFIX");
      expect(forgets).toEqual([]);
      expect((await stateOf(watched))?.owner).toBe(leaver);
    });

    it.each([
      ["address", "KEPT", { deleted: 0, kept: 1 }],
      ["prefix", "KEPT", { deleted: 3, kept: 1 }],
      [
        "prefix",
        "WAITING_FOR_PLATFORM",
        { deleted: 0, warnings: ["WAITING_FOR_PLATFORM"] },
      ],
      ["prefix", "UNREACHABLE", 503],
    ] as const)(
      "an entry under a %s that is not gone (%s) never ends as erased",
      async (where, code, kept) => {
        watched = await mine();
        underPrefix((id) => [`note:${id}#`]);
        says = (body) =>
          (body.sourceRefPrefix !== undefined) === (where === "prefix")
            ? kept
            : { deleted: 1 };
        const answer = await erase();
        expect(answer.ok).toBe(false);
        expect(answer.items).toEqual([
          expect.objectContaining({
            store: "brain",
            outcome: "failed",
            detail: `The Brain did not forget (${code})`,
          }),
        ]);
        expect((await stateOf(watched))?.owner).toBe(leaver);
        // The next run finds it and comes to its end.
        says = () => ({ deleted: 1 });
        expect((await erase()).failures).toEqual([]);
        expect(await stateOf(watched)).toBeUndefined();
      },
    );

    it("kept only after the rows are gone: not done, and not done when it is asked again", async () => {
      watched = await mine();
      followers.note = { ...followers.note!, entriesOf: async () => [] };
      says = (_body, there) =>
        there ? { deleted: 1 } : { deleted: 0, kept: 1 };
      for (let run = 0; run < 2; run += 1) {
        const answer = await erase();
        expect(answer.ok).toBe(false);
        expect(answer.failures.join()).toContain("has not forgotten");
      }
      expect(await stateOf(watched)).toBeUndefined();
    });

    it("only what went for certain is marked as private things of a leaver, never what stays", async () => {
      watched = await mine();
      const part = await mine({ noteId: watched, inherits: true });
      const kept = await mine();
      // Made from his note, and somebody else's.
      const made = await seedThing(client, org, { ownerUserId: colleague });
      await othersUse("note", kept);
      const { alsoMark } = followers.note!;
      followers.note = {
        ...followers.note!,
        alsoMark: async (sql, ref) => [
          ...((await alsoMark?.(sql, ref)) ?? []),
          ...(ref.id === watched
            ? [{ type: "note", id: made, organisationId: org.id }]
            : []),
        ],
      };
      // Nothing is forgotten after the commit, so the marks stay and can be read.
      says = (_body, there) => (there ? { deleted: 1 } : 503);
      expect((await erase()).failures).toEqual([]);
      expect((await stateOf(kept))?.owner).toBe(successor);
      const { rows } = await client.query<{ id: string; reason: string }>(
        `SELECT object_id AS id, forget_reason AS reason FROM brain_marks WHERE organisation_id = $1`,
        [org.id],
      );
      expect(
        Object.fromEntries(rows.map(({ id, reason }) => [id, reason])),
      ).toEqual({
        [watched]: "leaver_private",
        [part]: "leaver_private",
        [kept]: "source_forbids",
        [made]: "source_forbids",
      });
    });
  });
});
