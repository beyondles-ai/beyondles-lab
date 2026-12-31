/**
 * The last erasing of one thing (SPEC-access-core 14, 24y.5). Most types need one transaction, and then
 * this is `writeAccess` with `op: "purge"`. A type with `outsideErase`, or one that contains such a type,
 * needs three steps:
 *
 * 1. In a transaction: every check, and the mark of the product. Nothing is erased.
 * 2. Outside of every transaction: the product erases what lies elsewhere, what is contained first.
 * 3. In a transaction: every check again, then the rows.
 *
 * The step outside can only delay. Whatever does not end in a clear "done" leaves the row in the trash,
 * and the nightly job comes back for it.
 */
import { loadThing } from "./executor";
import { hasOutsideErase, typeOf } from "./registry";
import { askSoleUses, type OtherProducts } from "./using";
import type {
  AccessRegistry,
  Caller,
  Log,
  RunInTransaction,
  SqlExecutor,
  SystemCaller,
  ThingRef,
  WriteAccessResult,
} from "./types";
import { purgeStep, writeAccess, type PurgeStepResult } from "./write";

/** For one part, whoever asked. */
const RUN_MS = 60_000;
/** For all parts together, while a person waits at the screen. */
const SCREEN_MS = 25_000;
/** From then on it is late: the log says so every night, and `overdue` of `purgeDue` counts it. */
export const OVERDUE_MS = 3 * 86_400_000;

export interface EraseThingInput {
  transaction: RunInTransaction;
  registry: AccessRegistry;
  ref: ThingRef;
  caller: Caller | SystemCaller;
  confirm?: true;
  reason?: "expired" | "person-erased";
  /** How long all `run` together may take. Default: 25 seconds for a person, for a job 60 seconds each. */
  waitMs?: number;
  /** Only with `person-erased`: whose thing it has to be. */
  userId?: string;
  /**
   * Only read with `person-erased`: to ask who else can use the things of other products that work with
   * this one. One that fails to answer throws `AccessUnavailableError`, and nothing is erased. Without
   * `products` a thing another one works with waits for the nightly purge (`ERASE_LATER`), and so does one
   * with `NO_OTHER_PRODUCTS`: 30 days, and longer until somebody has asked.
   */
  products?: OtherProducts | null;
  now?: Date;
  log: Log;
}

/**
 * Erases one thing for good. Never call it inside a transaction: it opens its own. `409 ERASE_LATER` =
 * what lies outside is not gone yet, or a thing of a deleted person waits for its date because nobody can
 * prove that it was private. Nothing is erased, and the nightly job goes on.
 */
export function eraseThing(input: EraseThingInput): Promise<WriteAccessResult> {
  return eraseWith(input);
}

/** With something the nightly job writes in the transaction that erases. Not in the barrel. */
export async function eraseWith(
  input: EraseThingInput,
  { alongside, onLater, askedUses }: {
    alongside?: (tx: SqlExecutor) => Promise<void>;
    /** Who else can use what works with the thing: the job asked about many of a person at once. */
    askedUses?: readonly string[];
    /** Why it has to wait, for a job that has more to do. */
    onLater?: (why: string) => void;
  } = {},
): Promise<WriteAccessResult> {
  const { transaction, registry, ref, caller, log } = input;
  const soleUses =
    input.reason === "person-erased" && input.userId !== undefined && input.products
      ? await askSoleUses({
          transaction, registry, organisationId: ref.organisationId, userId: input.userId, things: [ref],
          products: input.products, log,
        })
      : askedUses;
  const operation = {
    ref,
    caller,
    op: "purge" as const,
    ...(input.now === undefined ? {} : { now: input.now }),
    ...(input.confirm === undefined ? {} : { confirm: input.confirm }),
    ...(input.reason === undefined ? {} : { reason: input.reason }),
    ...(input.userId === undefined ? {} : { userId: input.userId }),
    ...(soleUses === undefined ? {} : { soleUses }),
  };
  const ending = async (tx: SqlExecutor, written: WriteAccessResult): Promise<WriteAccessResult> => {
    if (written.ok) await alongside?.(tx);
    return written;
  };
  if (!hasOutsideErase(registry, ref.type)) {
    return transaction(async (tx) => ending(tx, await writeAccess(tx, registry, operation)));
  }

  const checked = await transaction((tx) => purgeStep(tx, registry, operation, { step: "check" }));
  if ("ok" in checked) return checked;
  const { outside, dueSince } = checked;
  const itself = { type: ref.type, id: ref.id };

  const waits = (why: string, detail: object = {}): WriteAccessResult => {
    onLater?.(why);
    log({
      level: "warn",
      code: "ACCESS_ERASE_LATER",
      message: "What lies outside is not erased yet, so the thing stays in the trash. The nightly job tries again.",
      detail: { ...itself, why, ...detail },
    });
    const now = (input.now ?? new Date()).getTime();
    const nightly = "system" in caller && caller.service === "purge-job";
    if (nightly && dueSince !== null && now - dueSince.getTime() >= OVERDUE_MS) {
      log({
        level: "error",
        code: "ACCESS_ERASE_OVERDUE",
        message: "A thing should be gone for days, and what lies outside of the product is still not erased.",
        detail: { ...itself, why },
      });
    }
    return { ok: false, status: 409, code: "ERASE_LATER" };
  };
  const split = (refusal: string): void =>
    log({
      level: "error",
      code: "ACCESS_ERASE_SPLIT",
      message: "What lies outside is erased, and the thing itself could not be. It is still there.",
      detail: { ...itself, refusal },
    });

  const budget = input.waitMs ?? ("system" in caller ? null : SCREEN_MS);
  const until = budget === null ? null : clock(budget);
  try {
    for (const one of outside) {
      const { why, error } = await runOutside(registry, one, until);
      if (why !== null) {
        return waits(why, { at: { type: one.type, id: one.id }, ...(error === undefined ? {} : { error }) });
      }
    }
  } finally {
    until?.stop();
  }

  let last: PurgeStepResult;
  let stillThere = false;
  try {
    const gone = new Set(outside.map(({ type, id }) => `${type}/${id}`));
    last = await transaction(async (tx) => {
      const written = (await purgeStep(tx, registry, operation, { step: "final", done: gone })) as WriteAccessResult;
      // "Not found" is also the answer to somebody who lost it a moment ago.
      if (!written.ok && written.status === 404) stillThere = (await loadThing(tx, registry, ref)) !== null;
      return ending(tx, written);
    });
  } catch (error) {
    split("ERROR");
    throw error;
  }
  if (last.ok) return last;
  if (last.code === "ERASE_LATER") return waits("PART_ADDED");
  if (last.status !== 404 || stillThere) split(last.code);
  return last;
}

interface Clock {
  over: boolean;
  readonly ends: Promise<typeof TOO_LATE>;
  stop(): void;
}
const TOO_LATE = Symbol("too late");

function clock(ms: number): Clock {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const made: Clock = {
    over: false,
    ends: new Promise((resolve) => {
      timer = setTimeout(() => {
        made.over = true;
        resolve(TOO_LATE);
      }, ms);
    }),
    stop: () => clearTimeout(timer),
  };
  return made;
}

/** `why: null` = a clear "done" in time. The words of the product reach the log only as a code. */
async function runOutside(
  registry: AccessRegistry,
  ref: ThingRef,
  until: Clock | null,
): Promise<{ why: string | null; error?: string }> {
  if (until?.over === true) return { why: "TIMEOUT" };
  const own = clock(RUN_MS);
  try {
    // In a promise of its own, so that a throw before the first await is caught as well.
    const work = (async (): Promise<unknown> => typeOf(registry, ref.type).outsideErase?.run({ ...ref }))();
    const answer = await Promise.race([work, own.ends, ...(until === null ? [] : [until.ends])]);
    if (answer === TOO_LATE) return { why: "TIMEOUT" };
    if (answer === "done") return { why: null };
    const later = (answer as { later?: unknown } | null | undefined)?.later;
    return { why: typeof later === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(later) ? later : "NO_ANSWER" };
  } catch (error) {
    return { why: "FAILED", error: error instanceof Error ? error.name : "unknown" };
  } finally {
    own.stop();
  }
}
