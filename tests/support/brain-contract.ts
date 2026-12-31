/**
 * The contract test of a Lab with The Brain (Dev #453, T8b; contract 1.9 of the
 * team of The Brain). A Lab hands over its cases; the real builder, the real
 * client and the real runner work, and The Brain is the fake of
 * `fake-brain.ts`. A case is run over both stores.
 *
 *   defineBrainContract({
 *     about: "What ExampleLab sends.",
 *     people: { anna: { teams: ["harbour"] }, ben: {} },
 *     requests: { today: "tests/contract/requests/today.json", target: "..." },
 *     drain: (now) => followMarks({ now }),   // the Lab's real runner
 *     cases: [{ name, arrange, trigger, takeBack, finds: ["anna"], hidden: ["ben"] }],
 *   });
 *
 * THE REQUEST FILES say, for each store, exactly what the Lab sends. They have
 * the parts of the files of the team of The Brain (lab, part, commit, written,
 * client, people, ids, calls, table), with `{name}` for every id of a run. They
 * are written by the real builder and never by hand:
 *
 *   BRAIN_CONTRACT_WRITE=1 <the run of the test>
 *
 * The switch is refused in CI and on a tree that is not clean. A file cannot
 * name its own commit, so it names the one it was made from.
 *
 * The runner behind `drain` reads its database, so the caller puts the call
 * inside a `describe` that needs one.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { format, resolveConfig } from "prettier";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LAB_KEY } from "@/lib/lab";
import { resetBrainClientForTests } from "@/lib/platform/memory";

import {
  fakeBrain,
  type BrainStore,
  type ContractAnswer,
  type FakeBrain,
  type SentToBrain,
} from "./fake-brain";

export interface ContractCase {
  name: string;
  /** Makes the rows of one run and names their ids: `org`, the people, teams and things. */
  arrange(): Promise<Readonly<Record<string, string>>>;
  /** What makes the Lab write. It is run twice in one test, so it has to be repeatable. */
  trigger(): Promise<void>;
  /** Makes the circle smaller. Left out where the case has no smaller circle. */
  narrow?(): Promise<void>;
  /** Takes the thing back: trash, delete, objection. */
  takeBack(): Promise<void>;
  /** The address the case writes under, with `{name}` for the ids. */
  sourceRef: string;
  /**
   * The further addresses of the same thing, when it stands under more than one
   * (also a start of addresses). A deletion and a smaller circle cover every one
   * of them, and no call may go to an address that is not named here.
   */
  otherRefs?: readonly string[];
  /** People of `people` who can read it after the trigger, and who cannot. Together all of them. */
  finds: readonly string[];
  hidden: readonly string[];
  /** The same after `narrow`. */
  narrowed?: { finds: readonly string[]; hidden: readonly string[] };
}

export interface ContractPerson {
  teams?: readonly string[];
  role?: "admin" | "member";
}

export interface BrainContractOptions {
  about: string;
  people: Readonly<Record<string, ContractPerson>>;
  cases: readonly ContractCase[];
  requests: Readonly<Record<BrainStore, string>>;
  /** The Lab's real runner: works through what is due at `now`. */
  drain(now: Date): Promise<unknown>;
}

interface Call {
  path: string;
  body: Record<string, unknown>;
  /** A call with the token of a person. Without it: the job token of the Lab. */
  as?: string;
}

export interface TableLine {
  name: string;
  calls: string[];
  repeat?: string[];
  withdraw?: string[];
  finds: string[];
  hidden: string[];
}

export interface RequestFile {
  about: string;
  lab: string;
  part: BrainStore;
  commit: string;
  written: string;
  client?: { file: string; status: string[]; reviewState: string[] };
  people: Record<string, ContractPerson>;
  ids: string[];
  calls: Record<string, Call>;
  table: TableLine[];
}

/** What a run has to come to: the parts that do not depend on the commit. */
export type BuiltFile = Omit<RequestFile, "commit" | "written">;

type After = "done" | "again";
const REFUSED = { write: "again", forget: "again" } as const;

/**
 * What the Lab does with its job after each answer of contract 1.7, as corrected
 * by 24z.23 (c) and 24z.26. `done`: nothing is ever sent again. `again`: the job
 * is kept and the same call goes out later, never at once. A new answer of the
 * fake needs a line here.
 */
const AFTER = {
  flow_off: { write: "done" },
  waiting_for_platform: { write: "done" },
  journal_only: { write: "done" },
  reader_added: { write: "done" },
  reader_not_active: { write: "done" },
  reader_not_confirmed: { write: "again" },
  decider_not_confirmed: { write: "done" },
  forget_kept: { forget: "again" },
  // With `owner_deleted`, `forget_kept` and `forget_released` are asked again in
  // the owner's name; `not_allowed_to_delete` is an answer (see below).
  forget_released: { forget: "again" },
  erasure_incomplete: { forget: "again" },
  not_allowed_to_delete: { forget: "again" },
  forget_waiting: { forget: "again" },
  finished_after_switch: { forget: "done" },
  invalid: REFUSED,
  migration_only: REFUSED,
  unauthorized: REFUSED,
  token_required: REFUSED,
  not_allowed: REFUSED,
  scope_missing: REFUSED,
  level_violation: REFUSED,
  organisation_suspended: REFUSED,
  not_found: REFUSED,
  one_store_required: REFUSED,
  moved_to_one_store: REFUSED,
  no_brain: REFUSED,
  not_available: REFUSED,
  review_removed: REFUSED,
  too_large: REFUSED,
  rate_limited: REFUSED,
  daily_limit: REFUSED,
  store_migrating: REFUSED,
  unavailable: REFUSED,
  server_error: REFUSED,
} satisfies Record<ContractAnswer, { write?: After; forget?: After }>;

const HOUR_MS = 3_600_000;
/** Past every pause a refused job may take, also a parked one. */
const NEXT_DAY_MS = 25 * HOUR_MS;
/** Past the seven days of an unconfirmed reader. */
const A_WEEK_ON_MS = 8 * 24 * HOUR_MS;
const later = (ms: number) => new Date(Date.now() + ms);

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** Every id of a run becomes `{name}`. An id nobody named must not reach a file. */
function named(value: unknown, ids: Readonly<Record<string, string>>): unknown {
  if (Array.isArray(value)) return value.map((one) => named(one, ids));
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(
      Object.entries(value).map(([key, one]) => [key, named(one, ids)]),
    );
  if (typeof value !== "string") return value;
  const text = Object.entries(ids).reduce(
    (now, [name, id]) => now.replaceAll(id, `{${name}}`),
    value,
  );
  if (UUID.test(text))
    throw new Error(`An id of the run has no name in the case: ${text}`);
  return text;
}

const filled = (text: string, ids: Readonly<Record<string, string>>) =>
  text.replace(/\{(\w+)\}/g, (whole, name: string) => ids[name] ?? whole);

/** Who of the file can read what stands under an address, by the circles of the fake. */
function readersAmong(
  brain: FakeBrain,
  people: BrainContractOptions["people"],
  ids: Readonly<Record<string, string>>,
  sourceRef: string,
): string[] {
  const circles = brain.readersOf(filled(sourceRef, ids));
  return Object.entries(people)
    .filter(([name, { teams = [] }]) =>
      circles.some(
        (circle) =>
          circle === "company" ||
          circle === `person:${ids[name]}` ||
          teams.some((team) => circle === `team:${ids[team]}`),
      ),
    )
    .map(([name]) => name);
}

/** A deletion may name a start of addresses in place of one address. */
const addressOf = ({ body }: SentToBrain) =>
  String(body.sourceRef ?? body.sourceRefPrefix);

/** The last body of `path` for each address. The order between addresses says nothing. */
const perAddress = (calls: readonly SentToBrain[], path: SentToBrain["path"]) =>
  new Map(
    calls
      .filter((call) => call.path === path)
      .map((call) => [addressOf(call), call.body]),
  );

/** Every address of the thing got its call, and no other address did. Empty = so. */
export function addressProblems(
  calls: readonly SentToBrain[],
  path: SentToBrain["path"],
  refs: readonly string[],
): string[] {
  const got = perAddress(calls, path);
  return [
    ...refs
      .filter((ref) => !got.has(ref))
      .map((ref) => `no ${path} for ${ref}`),
    ...[...got.keys()]
      .filter((ref) => !refs.includes(ref))
      .map((ref) => `${path} for ${ref}, which the thing does not have`),
  ];
}

/** Why a run does not come to what the file says. Empty = equal. */
export function differences(file: RequestFile, built: BuiltFile): string[] {
  const found: string[] = [];
  const stable = (value: unknown): string =>
    JSON.stringify(value, (_key, one: unknown) =>
      typeof one === "object" && one !== null && !Array.isArray(one)
        ? Object.fromEntries(
            Object.entries(one).sort(([a], [b]) => (a < b ? -1 : 1)),
          )
        : one,
    );
  for (const part of ["lab", "part", "client", "people", "ids"] as const)
    if (stable(file[part]) !== stable(built[part]))
      found.push(`${part} differs: ${stable(built[part])}`);
  for (const name of new Set([
    ...Object.keys(file.calls),
    ...Object.keys(built.calls),
  ]))
    if (stable(file.calls[name]) !== stable(built.calls[name]))
      found.push(`call ${name} differs: ${stable(built.calls[name])}`);
  if (stable(file.table) !== stable(built.table))
    found.push(`table differs: ${stable(built.table)}`);
  return found;
}

/** What must never stand in a request file: an id, an address of mail, a text nobody made up. */
export function madeUpProblems(
  file: RequestFile,
  made: { people: readonly string[]; texts: readonly string[] },
): string[] {
  const found: string[] = [];
  const whole = JSON.stringify(file);
  // The commit is 40 signs in a row and no id of a thing.
  if (UUID.test(whole)) found.push("an id");
  if (/[\w.+-]+@[\w-]+\.\w+/.test(whole)) found.push("an address of mail");
  for (const name of Object.keys(file.people))
    if (!made.people.includes(name)) found.push(`person ${name}`);
  for (const [call, { body }] of Object.entries(file.calls))
    for (const word of ["title", "content"] as const)
      if (body[word] !== undefined && !made.texts.includes(String(body[word])))
        found.push(`${word} of ${call}`);
  return found;
}

/**
 * The one form of a request file on disk, so that equal content means equal
 * bytes. Every object stands open, so the longer name of a renamed Lab never
 * moves a line break.
 */
export async function canonicalText(
  file: RequestFile,
  path: string,
): Promise<string> {
  return format(JSON.stringify(file, null, 2), {
    ...(await resolveConfig(path)),
    parser: "json",
  });
}

/** Why the switch may not write, or `null`. */
export function writeRefusal(state: {
  ci: string | undefined;
  changes: string;
}): string | null {
  if (state.ci !== undefined && state.ci !== "" && state.ci !== "false")
    return "A request file is never written in CI.";
  if (state.changes.trim() !== "")
    return "A request file is written from a clean tree only: it names the commit it was made from.";
  return null;
}

const git = (...args: string[]) =>
  execFileSync("git", args, { encoding: "utf8" }).trim();

/** The words the client of this Lab takes in an answer of `remember`, read from its own source. */
function clientWords(): NonNullable<RequestFile["client"]> {
  const file = "src/lib/brain-client/client.ts";
  const source = readFileSync(file, "utf8");
  const words = (name: string) => {
    const list = new RegExp(`const ${name}[^=]*=\\s*\\[([^\\]]*)\\]`).exec(
      source,
    )?.[1];
    if (list === undefined) throw new Error(`${file} has no ${name}`);
    return [...list.matchAll(/"([^"]+)"/g)].map((one) => one[1]);
  };
  return {
    file,
    status: words("STATUSES"),
    reviewState: words("REVIEW_STATES"),
  };
}

export function defineBrainContract(options: BrainContractOptions): void {
  const { cases, people, drain } = options;
  const writing = process.env.BRAIN_CONTRACT_WRITE === "1";
  // Asked once, before the first file is written: that write itself changes the tree.
  const refusal = writing
    ? writeRefusal({
        ci: process.env.CI,
        changes: git("status", "--porcelain"),
      })
    : null;

  for (const store of ["today", "target"] as const) {
    describe(`the contract with The Brain, store "${store}"`, () => {
      let brain: FakeBrain;
      let restore: () => void = () => undefined;

      /** A fresh Brain behind the network. */
      const plug = (forgetBuilt = true) => {
        restore();
        brain = fakeBrain(store, { forgetBuilt });
        restore = brain.install();
      };

      beforeEach(() => {
        vi.stubEnv("BRAIN_API_URL", "https://brain-api.test");
        vi.stubEnv("PLATFORM_API_URL", "https://platform.test");
        vi.stubEnv("PLATFORM_API_KEY", "lab-service-key");
        vi.stubEnv("ON_BEHALF_ISSUER", "beyondles-platform:staging");
        resetBrainClientForTests();
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        vi.spyOn(console, "info").mockImplementation(() => undefined);
        plug();
      });
      afterEach(() => {
        const refused = [...brain.refused];
        restore();
        restore = () => undefined;
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
        expect(refused).toEqual([]);
      });

      /** Runs one step and hands back what it made the Lab send. */
      const sentBy = async (step: () => Promise<void>, at?: Date) => {
        const from = brain.sent.length;
        await step();
        // "Now" is after the step: what it made due must not lie in the future.
        await drain(at ?? new Date());
        return brain.sent.slice(from);
      };
      const drained = async (at: Date) => sentBy(async () => undefined, at);
      /**
       * The address of the first call of `path`, the one a faked answer meets,
       * and the last body that went there.
       */
      const asked = (
        calls: readonly SentToBrain[],
        path: SentToBrain["path"],
      ) => {
        const first = calls.find((call) => call.path === path);
        expect(first).toBeDefined();
        const address = addressOf(first!);
        return { address, body: perAddress(calls, path).get(address)! };
      };
      /** Sent again: for every address it went to before, the very same body. */
      const sameAgain = (
        before: readonly SentToBrain[],
        after: readonly SentToBrain[],
        path: SentToBrain["path"],
        /** The one word that may differ: the owner asks in place of the decider. */
        except?: "decidedByUserId",
      ) => {
        const again = perAddress(after, path);
        for (const [address, body] of perAddress(before, path)) {
          const sent = again.get(address);
          if (except === undefined) expect(sent, address).toEqual(body);
          else
            expect(sent, address).toEqual({
              ...body,
              [except]: expect.any(String),
            });
        }
      };

      /** The whole run of every case, as the request file holds it. */
      const build = async (): Promise<BuiltFile> => {
        const calls: Record<string, Call> = {};
        const table: TableLine[] = [];
        const ids = new Set<string>();
        for (const one of cases) {
          plug();
          const made = await one.arrange();
          for (const name of Object.keys(made))
            if (name !== "org" && !(name in people)) ids.add(name);
          const short = one.name.replaceAll(/[^a-z0-9]+/gi, "-").toLowerCase();
          const own: string[] = [];
          const names = (sent: readonly SentToBrain[], step: string) =>
            sent.map((call, index) => {
              const said: Call = {
                path: `/api/memory/${call.path}`,
                body: named(call.body, made) as Record<string, unknown>,
                ...(call.person === null
                  ? {}
                  : { as: String(named(call.person, made)) }),
              };
              // The same request has one name within its case, whenever it is sent.
              const before = own.find(
                (name) => JSON.stringify(calls[name]) === JSON.stringify(said),
              );
              const name = before ?? `${short}.${step}${index + 1}`;
              if (before === undefined) own.push(name);
              calls[name] = said;
              return name;
            });
          const first = names(await sentBy(() => one.trigger()), "send");
          const repeat = names(await sentBy(() => one.trigger()), "again");
          const line = {
            name: one.name,
            calls: first,
            repeat,
            finds: [...one.finds],
            hidden: [...one.hidden],
          };
          let narrowed: TableLine | null = null;
          if (one.narrow !== undefined && one.narrowed !== undefined)
            narrowed = {
              name: `${one.name}, narrowed`,
              calls: [
                ...first,
                ...names(await sentBy(() => one.narrow!()), "narrow"),
              ],
              finds: [...one.narrowed.finds],
              hidden: [...one.narrowed.hidden],
            };
          table.push({
            ...line,
            withdraw: names(await sentBy(() => one.takeBack()), "back"),
          });
          if (narrowed !== null) table.push(narrowed);
        }
        return {
          about: options.about,
          lab: LAB_KEY,
          part: store,
          ...(store === "today" ? { client: clientWords() } : {}),
          people: structuredClone(people) as RequestFile["people"],
          ids: [...ids],
          calls,
          table,
        };
      };

      it("sends exactly what the request file says: address, token and body", async () => {
        const path = options.requests[store];
        const built = await build();
        if (writing) {
          expect(refusal).toBeNull();
          const commit = git("rev-parse", "HEAD");
          const { about, lab, part, ...rest } = built;
          const file: RequestFile = {
            about,
            lab,
            part,
            commit,
            written: `written by the real builder of ${LAB_KEY} at ${commit}`,
            ...rest,
          };
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, await canonicalText(file, path));
          return;
        }
        const file = JSON.parse(readFileSync(path, "utf8")) as RequestFile;
        expect(differences(file, built)).toEqual([]);
      });

      describe.each(cases.map((one) => [one.name, one] as const))(
        "%s",
        (_name, one) => {
          const readers = (
            made: Readonly<Record<string, string>>,
            address = one.sourceRef,
          ) => readersAmong(brain, people, made, address);
          /** Every address of the thing, with the ids of this run. */
          const refsOf = (made: Readonly<Record<string, string>>) =>
            [one.sourceRef, ...(one.otherRefs ?? [])].map((ref) =>
              filled(ref, made),
            );
          /** Nothing stands for anyone, under any address. */
          const gone = (made: Readonly<Record<string, string>>) => {
            for (const ref of refsOf(made))
              expect(readers(made, ref), ref).toEqual([]);
          };
          /** A write that did not get through: sent again, and to the thing only. */
          const writtenAgain = async (
            made: Readonly<Record<string, string>>,
            before: readonly SentToBrain[],
          ) => {
            const after = await drained(later(NEXT_DAY_MS));
            const { address, body } = asked(before, "remember");
            expect(perAddress(after, "remember").get(address)).toEqual(body);
            sameAgain(before, after, "remember");
            const refs = refsOf(made);
            for (const sent of perAddress(after, "remember").keys())
              expect(refs).toContain(sent);
            expect(readers(made)).toEqual(one.finds);
          };
          /** A deletion that did not get through: every address, as before. */
          const erasedAgain = async (
            made: Readonly<Record<string, string>>,
            before: readonly SentToBrain[],
            except?: "decidedByUserId",
          ) => {
            const after = await drained(later(NEXT_DAY_MS));
            expect(addressProblems(after, "forget", refsOf(made))).toEqual([]);
            sameAgain(before, after, "forget", except);
            gone(made);
          };
          /** Arranged, triggered and worked through. */
          const written = async () => {
            const made = await one.arrange();
            await sentBy(() => one.trigger());
            return made;
          };

          it("reaches the people who may see it and nobody else", async () => {
            expect([...one.finds, ...one.hidden].sort()).toEqual(
              Object.keys(people).sort(),
            );
            const made = await written();
            expect(readers(made)).toEqual(one.finds);
          });

          it("the same trigger twice names the same address and changes nothing", async () => {
            const made = await one.arrange();
            const refs = (sent: readonly SentToBrain[]) =>
              sent
                .filter((call) => call.path === "remember")
                .map((call) => call.body.sourceRef);
            const first = refs(await sentBy(() => one.trigger()));
            expect(first).toContain(filled(one.sourceRef, made));
            expect(refs(await sentBy(() => one.trigger()))).toEqual(first);
            expect(readers(made)).toEqual(one.finds);
          });

          if (one.narrow !== undefined && one.narrowed !== undefined) {
            const { finds, hidden } = one.narrowed;
            it("narrowing leaves nothing for the old circle", async () => {
              expect([...finds, ...hidden].sort()).toEqual(
                Object.keys(people).sort(),
              );
              const made = await written();
              const refs = refsOf(made);
              const stood = refs.filter(
                (ref) => brain.readersOf(ref).length > 0,
              );
              const sent = await sentBy(() => one.narrow!());
              expect(addressProblems(sent, "forget", refs)).toEqual([]);
              expect(readers(made)).toEqual(finds);
              const forgets = perAddress(sent, "forget");
              const remembers = perAddress(sent, "remember");
              for (const ref of remembers.keys()) expect(refs).toContain(ref);
              // A smaller circle is no deletion: no reason, then the whole new circle.
              for (const ref of new Set([refs[0], ...stood])) {
                expect(forgets.get(ref)?.reason, ref).toBeUndefined();
                expect(remembers.get(ref)?.readersMode, ref).toBe("replace");
                expect(readers(made, ref), ref).toEqual(finds);
              }
              for (const ref of refs.slice(1))
                if (!stood.includes(ref))
                  for (const name of readers(made, ref))
                    expect(finds, ref).toContain(name);
            });
          }

          it("taking it back removes it, and names why", async () => {
            const made = await written();
            const sent = await sentBy(() => one.takeBack());
            gone(made);
            expect(addressProblems(sent, "forget", refsOf(made))).toEqual([]);
            for (const { path, body } of sent)
              if (path === "forget")
                expect(body.reason).toEqual(expect.any(String));
          });

          const answers = Object.entries(AFTER) as [
            ContractAnswer,
            { write?: After; forget?: After },
          ][];

          it.each(answers.filter(([, after]) => after.write !== undefined))(
            'a write answered "%s"',
            async (answer, after) => {
              const made = await one.arrange();
              brain.answerNext(answer, "remember");
              const sent = await sentBy(() => one.trigger());
              const { body } = asked(sent, "remember");
              // A write for the whole company names no reader, so no warning about one can come back.
              const object = body.object as { visibility?: string };
              if (
                answer.startsWith("reader_not") &&
                object.visibility === "organisation" &&
                body.readers === undefined
              )
                return;
              // Never at once: a job that is kept waits.
              expect(await drained(new Date())).toEqual([]);
              if (after.write === "done") {
                expect(await drained(later(A_WEEK_ON_MS))).toEqual([]);
                if (answer === "flow_off") expect(readers(made)).toEqual([]);
                return;
              }
              await writtenAgain(made, sent);
            },
          );

          it.each(answers.filter(([, after]) => after.forget !== undefined))(
            'a deletion answered "%s"',
            async (answer, after) => {
              const made = await written();
              brain.answerNext(answer, "forget");
              const sent = await sentBy(() => one.takeBack());
              const { body } = asked(sent, "forget");
              expect(await drained(new Date())).toEqual([]);
              // To the trash of the person who deleted, or only his access ends.
              const decided = body.reason === "owner_deleted";
              const keptAsAsked = answer === "not_allowed_to_delete" && decided;
              // Only this person's share of the answer: the owner asks next.
              const ownerAsks =
                (answer === "forget_kept" || answer === "forget_released") &&
                decided;
              if (after.forget === "done" || keptAsAsked) {
                // Nothing is sent again, so every address has had its call by now.
                expect(addressProblems(sent, "forget", refsOf(made))).toEqual(
                  [],
                );
                expect(await drained(later(A_WEEK_ON_MS))).toEqual([]);
                return;
              }
              await erasedAgain(
                made,
                sent,
                ownerAsks ? "decidedByUserId" : undefined,
              );
            },
          );

          it("a write whose answer got lost is sent again and stands once", async () => {
            const made = await one.arrange();
            brain.loseNextAnswer("remember");
            const sent = await sentBy(() => one.trigger());
            expect(await drained(new Date())).toEqual([]);
            await writtenAgain(made, sent);
          });

          it("a deletion whose answer got lost is sent again", async () => {
            const made = await written();
            brain.loseNextAnswer("forget");
            const sent = await sentBy(() => one.takeBack());
            expect(await drained(new Date())).toEqual([]);
            await erasedAgain(made, sent);
          });

          if (store === "target") {
            it("before The Brain can forget there, nothing is written and the job is kept", async () => {
              plug(false);
              const made = await written();
              expect(brain.sent.map((call) => call.path)).not.toContain(
                "remember",
              );
              expect(readers(made)).toEqual([]);
              expect(await drained(later(NEXT_DAY_MS))).not.toEqual([]);
            });
          }
        },
      );

      if (store === "target")
        it.todo(
          "the effect of the reason in the new store: stage 10 of The Brain",
        );
    });
  }
}
