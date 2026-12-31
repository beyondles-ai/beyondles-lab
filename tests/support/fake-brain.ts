/**
 * The Brain, played at the network (Dev #453, T8a). The Lab's real builder, the
 * real client and the real runner work; only what would leave the machine ends
 * here: the token request to the platform and the two writing doors of The
 * Brain, `remember` and `forget`.
 *
 *   const brain = fakeBrain("today");
 *   const restore = brain.install();
 *   ... the Lab does its work ...
 *   brain.sent;                 // every request, with the person of its token
 *   brain.readersOf("note:1");  // who could read it now
 *   restore();
 *
 * TWO STORES. `today` is the store a company is on now: every forget erases,
 * whatever its reason; a word it does not know is skipped; writing again adds a
 * circle and never takes one away. `target` is the new store: a word it does not
 * know is refused, a forget without a reason erases nothing, `replace` names the
 * whole circle, and `forget` answers 503 until it is built there
 * (`forgetBuilt`, stage 10 of The Brain).
 *
 * THE RULE OF THIS FILE: never kinder than the real one. Where the contract
 * leaves something open, the fake takes the reading that shows more readers or
 * erases less.
 *
 * "Contract x.y" below is section 1 of `CONTRACTS-products.md` of the team of
 * The Brain; "24z..." is a ruling of the spec of Dev #453 that corrects it.
 *
 * The addresses come from the settings (`PLATFORM_API_URL`, `BRAIN_API_URL`).
 * Everything else is refused, so no test ever reaches the network.
 */
import { LAB_KEY } from "@/lib/lab";

export type BrainStore = "today" | "target";

export interface SentToBrain {
  path: "remember" | "forget";
  /** The person in the token; `null` for a job. */
  person: string | null;
  organisationId: string;
  body: Record<string, unknown>;
}

type Path = SentToBrain["path"];

interface Refusal {
  status: number;
  code: string;
  details?: Record<string, string>;
  /** Seconds in `Retry-After`. */
  retryAfter?: number;
}

/** An answer of the table: a refusal, or what a 200 of one door says. */
type Row =
  | { refusal: Refusal; onToday?: Refusal }
  | {
      on: Path;
      because?: string;
      warning?: string;
      status?: string;
      /** A forget that only takes the person off: the others go on reading. */
      released?: boolean;
    };

const refusal = (
  status: number,
  code: string,
  more: Partial<Refusal> = {},
): Row => ({ refusal: { status, code, ...more } });

/** One name for each line of table 1.7, as corrected by 24z.23 (c) and 24z.26. */
const ANSWERS = {
  // 1.7 "200 noNodeBecause: flow_off": knowledge is switched off, nothing is stored.
  flow_off: { on: "remember", because: "flow_off" },
  // 1.7 "200 noNodeBecause: waiting_for_platform": The Brain goes on by itself.
  waiting_for_platform: { on: "remember", because: "waiting_for_platform" },
  // 1.7 "200 other noNodeBecause": a line in the journal only.
  journal_only: { on: "remember", because: "too_short" },
  // 1.3: the same text for one more reader.
  reader_added: { on: "remember", status: "reader_added" },
  // 24z.26 (a): that reader is not in the circle, the write is done.
  reader_not_active: { on: "remember", warning: "READER_NOT_ACTIVE" },
  // 24z.26 (a): taken away is done, added is nobody.
  reader_not_confirmed: { on: "remember", warning: "READER_NOT_CONFIRMED" },
  // 1.2 "decidedByUserId": the entry is written all the same.
  decider_not_confirmed: { on: "remember", warning: "DECIDER_NOT_CONFIRMED" },
  // 1.5 "Answer": `kept`, so nothing counts as erased (24z.28 h).
  forget_kept: { on: "forget", warning: "" },
  // 1.5 "Answer": `released`, the person was only one reader of several.
  forget_released: { on: "forget", released: true },
  // 1.5 "Warnings": not everything of it is gone yet.
  erasure_incomplete: { on: "forget", warning: "ERASURE_INCOMPLETE" },
  // 1.5 "Warnings".
  not_allowed_to_delete: { on: "forget", warning: "NOT_ALLOWED_TO_DELETE" },
  forget_waiting: { on: "forget", warning: "WAITING_FOR_PLATFORM" },
  finished_after_switch: { on: "forget", warning: "finished_after_switch" },
  // 1.7 "400 VALIDATION".
  invalid: refusal(400, "VALIDATION", { details: { field: "content" } }),
  // 1.7: this reference is closed for new writes.
  migration_only: refusal(400, "VALIDATION", {
    details: { reason: "migration_only" },
  }),
  // 1.7 "401": the client asks once more with a fresh token and gets it again.
  unauthorized: refusal(401, "UNAUTHORIZED"),
  token_required: refusal(401, "TOKEN_REQUIRED"),
  // 1.7 "403".
  not_allowed: refusal(403, "NOT_ALLOWED_FOR_CALLER"),
  scope_missing: refusal(403, "SCOPE_MISSING"),
  level_violation: refusal(403, "level_violation"),
  organisation_suspended: refusal(403, "ORGANISATION_SUSPENDED"),
  // 1.7 "404".
  not_found: refusal(404, "NOT_FOUND"),
  // 1.7 "409", and `NO_BRAIN` of 24z.23 (c).
  one_store_required: refusal(409, "ONE_STORE_REQUIRED"),
  moved_to_one_store: refusal(409, "MOVED_TO_ONE_STORE"),
  no_brain: refusal(409, "NO_BRAIN"),
  // 1.7 "410".
  not_available: refusal(410, "NOT_AVAILABLE_ONE_STORE"),
  review_removed: refusal(410, "REVIEW_REMOVED"),
  // 1.7 "413".
  too_large: refusal(413, "TOO_LARGE"),
  // 1.7 "429 with Retry-After".
  rate_limited: refusal(429, "RATE_LIMITED", { retryAfter: 60 }),
  // 1.7 "429 without Retry-After"; the old store says it with its own word (24z.23 c).
  daily_limit: {
    refusal: { status: 429, code: "RATE_LIMITED" },
    onToday: { status: 429, code: "SOURCE_DAILY_CAP" },
  },
  // 1.7 "503 STORE_MIGRATING, Retry-After: 30".
  store_migrating: refusal(503, "STORE_MIGRATING", { retryAfter: 30 }),
  // 1.7 "503": short outage.
  unavailable: refusal(503, "BRAIN_STORE_UNAVAILABLE"),
  // 24z.23 (c): 500 and 502 are sent again.
  server_error: refusal(500, "INTERNAL_ERROR"),
} satisfies Record<string, Row>;

export type ContractAnswer = keyof typeof ANSWERS;

export interface FakeBrain {
  /** Every `remember` and `forget` with a token of the fake, also a refused or lost one. */
  sent: readonly SentToBrain[];
  /** Calls nobody played. Code that never throws hides them from a test. */
  refused: readonly string[];
  /** Who can read the entries under this address: "company", "team:<id>", "person:<id>". */
  readersOf(sourceRef: string): readonly string[];
  /**
   * The next call gets this answer, once. A 200 answer waits for the next call
   * of its own door; a refusal takes the next call of `path`, or of either.
   */
  answerNext(answer: ContractAnswer, path?: Path): void;
  /** The next call (of `path`) arrives, but the caller gets a timeout. */
  loseNextAnswer(path?: Path): void;
  /** Replaces `fetch`; the answer puts the one of before back. */
  install(): () => void;
}

export interface FakeBrainOptions {
  /** `target` only: `forget` is built there (stage 10 of The Brain). */
  forgetBuilt?: boolean;
  /** Who answers what is neither the token door nor The Brain. */
  rest?: typeof fetch;
}

interface Entry {
  id: number;
  organisationId: string;
  source: string;
  sourceRef: string;
  /** Where it lies; the old store keeps one entry per brain. */
  brain: string;
  readers: Set<string>;
  text: string;
}

/** Contract 1.2: everything the new store knows. Anything else is 400. */
const REMEMBER_WORDS = [
  "kind",
  "content",
  "title",
  "source",
  "sourceRef",
  "event",
  "target",
  "object",
  "readers",
  "readersMode",
  "decidedByUserId",
  "situation",
  "reason",
  "condition",
  "result",
  "occurredAt",
  "validUntil",
  "language",
  "category",
  "tags",
  "links",
  "knowledgeType",
  "capabilityId",
  "stepId",
  "runId",
  "taskId",
  "conversationId",
  "retrievalId",
  "dryRun",
];
const KINDS = ["fact", "decision", "event", "task", "text", "question"];
/** Contract 1.5. */
const FORGET_WORDS = [
  "source",
  "sourceRef",
  "sourceRefPrefix",
  "brainIds",
  "reason",
  "decidedByUserId",
];
const REASONS = [
  "person_request",
  "customer_leaves",
  "leaver_private",
  "source_forbids",
  "owner_deleted",
  "retention",
];

class Refused extends Error {
  constructor(readonly refusal: Refusal) {
    super(refusal.code);
  }
}

const badField = (field: string) =>
  new Refused({ status: 400, code: "VALIDATION", details: { field } });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function textOf(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || value === "" || value.length > max)
    throw badField(field);
  return value;
}

/** The brain an entry lands in. What names none is the brain of the company. */
function brainOf(body: Record<string, unknown>): string {
  const { target, object } = body;
  const named = isRecord(target) ? target : isRecord(object) ? object : {};
  const level = named.brain ?? named.visibility;
  if ((level === "private" || level === "personal") && named.ownerUserId)
    return `person:${String(named.ownerUserId)}`;
  if ((level === "collection" || level === "team") && named.collectionId)
    return `team:${String(named.collectionId)}`;
  return "company";
}

/** `user:<id>`, `{ userId }` and their likes as the word of `readersOf`. */
function readerOf(value: unknown): string {
  const [kind, id] = isRecord(value)
    ? value.userId
      ? ["user", value.userId]
      : ["team", value.teamId]
    : String(value).split(":");
  return kind === "org"
    ? "company"
    : `${kind === "user" ? "person" : "team"}:${String(id)}`;
}

/** A reader as a warning names it. */
const principalOf = (reader: string) => reader.replace(/^person:/, "user:");

const sameReaders = (one: Set<string>, other: Set<string>) =>
  one.size === other.size && [...one].every((reader) => other.has(reader));

/** The path below one of the two addresses in the settings, or `null`. */
function pathBelow(setting: string | undefined, url: URL): string | null {
  if (!setting?.trim()) return null;
  const base = new URL(setting.trim());
  const start = base.pathname.replace(/\/+$/, "");
  return url.origin === base.origin && url.pathname.startsWith(`${start}/`)
    ? url.pathname.slice(start.length)
    : null;
}

const good = (data: unknown) => Response.json({ success: true, data });

function refuse({ status, code, details, retryAfter }: Refusal): Response {
  return Response.json(
    {
      success: false,
      error: { code, message: code, ...(details && { details }) },
    },
    {
      status,
      headers:
        retryAfter === undefined ? {} : { "Retry-After": String(retryAfter) },
    },
  );
}

/** The token says who it is for, so a client that kept one still works. */
const TOKEN = "fake-brain.";

function claimsOf(
  header: string | null,
): { organisationId: string; person: string | null } | null {
  if (!header?.startsWith(`Bearer ${TOKEN}`)) return null;
  const claims = header.slice(`Bearer ${TOKEN}`.length);
  return JSON.parse(Buffer.from(claims, "base64url").toString("utf8")) as {
    organisationId: string;
    person: string | null;
  };
}

export function fakeBrain(
  store: BrainStore,
  options: FakeBrainOptions = {},
): FakeBrain {
  const sent: SentToBrain[] = [];
  const refused: string[] = [];
  let entries: Entry[] = [];
  let lastId = 0;
  const brains = new Map<string, string>();
  const forced: { row: Row; path: Path | undefined; times: number }[] = [];
  const lost: { path: Path | undefined }[] = [];

  function brainId(brain: string): string {
    let id = brains.get(brain);
    if (id === undefined) {
      id = `00000000-0000-4000-8000-${String(brains.size + 1).padStart(12, "0")}`;
      brains.set(brain, id);
    }
    return id;
  }

  /** The answer that waits for this door, taken out of the queue. */
  function forcedFor(path: Path): Row | null {
    const at = forced.findIndex(
      (one) => one.path === undefined || one.path === path,
    );
    if (at < 0) return null;
    const one = forced[at];
    if (--one.times === 0) forced.splice(at, 1);
    return one.row;
  }

  function remember(
    call: SentToBrain,
    row: Extract<Row, { on: Path }> | null,
  ): Record<string, unknown> {
    const { body, organisationId } = call;
    const newStore = store === "target";
    const sourceRef = textOf(body.sourceRef, "sourceRef", 500);
    const content = textOf(body.content, "content", 50_000);
    const replace = newStore && body.readersMode === "replace";
    const named = newStore && Array.isArray(body.readers) ? body.readers : [];
    if (newStore) {
      const unknown = Object.keys(body).find(
        (word) => !REMEMBER_WORDS.includes(word),
      );
      if (unknown !== undefined) throw badField(unknown);
      if (!KINDS.includes(String(body.kind))) throw badField("kind");
      if ((body.kind === "event") !== (body.event !== undefined))
        throw badField("event");
      if (
        isRecord(body.source)
          ? body.kind !== "fact"
          : body.source !== undefined && body.source !== LAB_KEY
      )
        throw badField("source");
      if (![undefined, "add", "replace"].includes(body.readersMode as string))
        throw badField("readersMode");
      // 1.1 and 1.4: only a job names readers, replaces a circle or says who decided.
      if (
        call.person !== null &&
        (named.length > 0 || replace || body.decidedByUserId !== undefined)
      )
        throw new Refused({ status: 403, code: "NOT_ALLOWED_FOR_CALLER" });
      if (replace && named.length === 0 && !isRecord(body.object))
        throw badField("readers");
    } else if (typeof body.kind !== "string") {
      throw badField("kind");
    }

    const source = typeof body.source === "string" ? body.source : LAB_KEY;
    const brain = brainOf(body);
    // The old store has never heard of `readers`. Without `object` the new one
    // gets the brain of the company as well, unless `replace` names the readers.
    const circle = new Set<string>(
      replace && !isRecord(body.object) && !isRecord(body.target)
        ? []
        : [brain],
    );
    for (const reader of named) circle.add(readerOf(reader));
    const text = JSON.stringify([body.title ?? null, content]);
    const mine = entries.filter(
      (one) =>
        one.organisationId === organisationId &&
        one.source === source &&
        one.sourceRef === sourceRef,
    );
    const before = new Set(mine.flatMap((one) => [...one.readers]));
    /** 1.4: who is not named loses it at once, also when nothing is stored. */
    const takeAway = () => {
      if (!replace) return;
      for (const one of mine)
        for (const reader of one.readers)
          if (!circle.has(reader)) one.readers.delete(reader);
    };

    const nothing = {
      id: null,
      brainId: null,
      brainKind: null,
      status: "unchanged",
      reviewState: "confirmed",
      warnings: [],
      caseId: null,
      nodeId: null,
    };
    const because =
      newStore && body.dryRun === true ? "dry_run" : (row?.because ?? null);
    if (because === "flow_off" || because === "dry_run") {
      if (because === "flow_off") takeAway();
      return { ...nothing, noNodeBecause: because };
    }

    const warnings: string[] = [];
    if (row?.warning === "READER_NOT_ACTIVE") {
      const gone = named.length > 0 ? readerOf(named[0]) : brain;
      circle.delete(gone);
      warnings.push(`${row.warning}:${principalOf(gone)}`);
    } else if (row?.warning === "READER_NOT_CONFIRMED") {
      const added = [...circle].filter((reader) => !before.has(reader));
      const first = named.length > 0 ? readerOf(named[0]) : brain;
      for (const reader of added) circle.delete(reader);
      warnings.push(`${row.warning}:${principalOf(first)}`);
    } else if (row?.warning) {
      warnings.push(row.warning);
    }

    let entry: Entry | undefined;
    let status: string;
    const add = () => {
      const made = {
        id: ++lastId,
        organisationId,
        source,
        sourceRef,
        brain,
        readers: new Set(circle),
        text,
      };
      entries.push(made);
      status = "created";
      return made;
    };
    if (replace) {
      entry = mine[0];
      if (entry === undefined) entry = add();
      else {
        status =
          entry.text !== text
            ? "updated"
            : sameReaders(before, circle)
              ? "unchanged"
              : "reader_added";
        entry.text = text;
        entry.readers = new Set(circle);
        entries = entries.filter((one) => one === entry || !mine.includes(one));
      }
    } else {
      entry = newStore
        ? (mine.find(
            (one) =>
              one.text === text &&
              [...circle].every((reader) => one.readers.has(reader)),
          ) ?? mine.find((one) => sameReaders(one.readers, circle)))
        : mine.find((one) => one.brain === brain);
      if (entry !== undefined) {
        status = entry.text === text ? "unchanged" : "updated";
        entry.text = text;
      } else if (newStore && (entry = mine.find((one) => one.text === text))) {
        // 1.3: the same text for another circle is one entry with more readers.
        for (const reader of circle) entry.readers.add(reader);
        status = "reader_added";
      } else entry = add();
    }

    const answer = {
      id: entry.id,
      brainId: brainId(brain),
      brainKind: brain.startsWith("person:")
        ? "personal"
        : brain.startsWith("team:")
          ? "team"
          : "company",
      status: row?.status ?? status!,
      reviewState: "confirmed",
    };
    if (!newStore && row === null) return answer;
    return {
      ...answer,
      warnings,
      caseId: `00000000-0000-4000-9000-${String(entry.id).padStart(12, "0")}`,
      nodeId:
        because === null
          ? `00000000-0000-4000-a000-${String(entry.id).padStart(12, "0")}`
          : null,
      noNodeBecause: because,
    };
  }

  function forget(
    { body, organisationId }: SentToBrain,
    row: Extract<Row, { on: Path }> | null,
  ): Record<string, unknown> {
    const newStore = store === "target";
    const { sourceRef, sourceRefPrefix, reason } = body;
    if ((sourceRef === undefined) === (sourceRefPrefix === undefined))
      throw badField("sourceRef");
    if (sourceRef !== undefined) textOf(sourceRef, "sourceRef", 500);
    else if (textOf(sourceRefPrefix, "sourceRefPrefix", 500).length < 3)
      throw badField("sourceRefPrefix");
    if (newStore) {
      const unknown = Object.keys(body).find(
        (word) => !FORGET_WORDS.includes(word),
      );
      if (unknown !== undefined) throw badField(unknown);
      if (reason !== undefined && !REASONS.includes(String(reason)))
        throw badField("reason");
      if (reason === "owner_deleted" && !body.decidedByUserId)
        throw badField("decidedByUserId");
    }

    const brainIds = Array.isArray(body.brainIds) ? body.brainIds : null;
    const found = entries.filter(
      (one) =>
        one.organisationId === organisationId &&
        one.source === (body.source ?? LAB_KEY) &&
        (sourceRef !== undefined
          ? one.sourceRef === sourceRef
          : one.sourceRef.startsWith(String(sourceRefPrefix))) &&
        (brainIds === null || brainIds.includes(brainId(one.brain))),
    );
    const erase = () => {
      entries = entries.filter((one) => !found.includes(one));
    };
    const n = found.length;

    if (row?.released) return { deleted: 0, kept: 0, released: Math.max(n, 1) };
    if (row !== null && row.warning !== "finished_after_switch") {
      return {
        deleted: 0,
        kept: Math.max(n, 1),
        released: 0,
        ...(row.warning && { warnings: [row.warning] }),
      };
    }
    const warnings = row?.warning ? { warnings: [row.warning] } : {};
    if (!newStore) {
      erase();
      return { deleted: n, ...warnings };
    }
    // 1.5 "missing": a job is told `deleted: n`, but nothing is erased.
    if (reason === undefined) return { deleted: n, kept: n, released: 0 };
    // 1.5 "retention": what reached The Brain stays.
    if (reason === "retention") return { deleted: 0, kept: n, released: 0 };
    erase();
    return { deleted: n, kept: 0, released: 0, ...warnings };
  }

  /** The answer of one door, after the queue and the state of the store. */
  function answer(call: SentToBrain): Response {
    const row = forcedFor(call.path);
    if (row !== null && "refusal" in row)
      return refuse(
        store === "today" ? (row.onToday ?? row.refusal) : row.refusal,
      );
    // 1.5 "Not built yet" (24z.23 g): the new store cannot forget before stage 10.
    if (call.path === "forget" && store === "target" && !options.forgetBuilt)
      return refuse({ status: 503, code: "BRAIN_STORE_UNAVAILABLE" });
    try {
      return good((call.path === "remember" ? remember : forget)(call, row));
    } catch (error) {
      if (error instanceof Refused) return refuse(error.refusal);
      throw error;
    }
  }

  const play: typeof fetch = async (input, init) => {
    const request = new Request(
      input instanceof Request ? input.clone() : input,
      init,
    );
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    const platform = pathBelow(process.env.PLATFORM_API_URL, url);
    const memory = pathBelow(process.env.BRAIN_API_URL, url);
    const text = await request.clone().text();
    let body: Record<string, unknown> = {};
    try {
      const read: unknown = JSON.parse(text);
      if (isRecord(read)) body = read;
    } catch {
      // No body, or none that is JSON: the door says so itself.
    }

    if (
      method === "POST" &&
      platform === "/api/on-behalf/token" &&
      body.audience === "brain"
    ) {
      const claims = JSON.stringify({
        organisationId: body.organisationId,
        person: body.userId ?? null,
      });
      return good({
        token: `${TOKEN}${Buffer.from(claims).toString("base64url")}`,
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      });
    }

    const door = /^\/api\/memory\/(remember|forget)$/.exec(memory ?? "");
    const name = `${method} ${url.host}${url.pathname}`;
    if (method === "POST" && door !== null) {
      const claims = claimsOf(request.headers.get("authorization"));
      if (claims === null) {
        refused.push(name);
        return refuse({ status: 401, code: "TOKEN_REQUIRED" });
      }
      const call: SentToBrain = { path: door[1] as Path, ...claims, body };
      sent.push(call);
      const response = answer(call);
      const at = lost.findIndex(
        (one) => one.path === undefined || one.path === call.path,
      );
      if (at < 0) return response;
      lost.splice(at, 1);
      throw new DOMException("The answer was lost.", "TimeoutError");
    }

    if (options.rest !== undefined) return options.rest(input, init);
    refused.push(name);
    throw new Error(
      `fake Brain: nobody plays ${name}, and no test reaches the network`,
    );
  };

  return {
    sent,
    refused,
    readersOf: (sourceRef) =>
      [
        ...new Set(
          entries
            .filter((one) => one.sourceRef === sourceRef)
            .flatMap((one) => [...one.readers]),
        ),
      ].sort(),
    answerNext(name, path) {
      const row: Row = ANSWERS[name];
      forced.push({
        row,
        path: "on" in row ? row.on : path,
        // The client answers a 401 with a fresh token, once; the real one stays.
        times: "refusal" in row && row.refusal.status === 401 ? 2 : 1,
      });
    },
    loseNextAnswer(path) {
      lost.push({ path });
    },
    install() {
      const before = globalThis.fetch;
      globalThis.fetch = play;
      return () => {
        globalThis.fetch = before;
      };
    },
  };
}
