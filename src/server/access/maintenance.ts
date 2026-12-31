import "server-only";

import { AsyncLocalStorage } from "node:async_hooks";

import { writesClosed } from "@/lib/access/maintenance";
import {
  AccessUnavailableError,
  type AccessPlatformClient,
  type Caller,
  type RunInTransaction,
  type SqlExecutor,
} from "@/lib/platform-client/core/access-list";
import type {
  AccessServiceConfig,
  RouteHandlers,
} from "@/lib/platform-client/next/access-routes";

/**
 * Closed writes at the access routes (src/lib/access/maintenance.ts). The
 * shared handlers know nothing of it, so each request carries a note: as soon
 * as the proof of a WRITING request has named its organisation, the note is
 * asked. A request without a proof gets its 401 or 403 as always and learns
 * nothing about the organisation.
 */
interface Note {
  writes: boolean;
  closed: boolean;
  /** Named by the proof, or by the body behind the platform's key. */
  organisationId?: string;
  /** Where the request stands after a transaction that wrote (see `assertMayTell`). */
  afterSave?: "no" | "saved" | "read again";
  /** What was asked for stands on the platform: a refusal after that is no "try again". */
  standsElsewhere?: boolean;
}
const current = new AsyncLocalStorage<Note>();

/** POST routes that only read. Everything else that is no GET writes. */
const READING =
  /^(labels|[^/]+\/[^/]+\/preview|consents\/(check|used)|things\/(summary|titles)|references\/check|owned-shared)$/;

/**
 * Does a request to this path only read? `consents/check` reads, except in a
 * Lab that has a type made from sources: there the check also ends the open
 * questions of a source that left (HOST-CONTRACT 9.10 step 11), and that is a
 * write which must wait while the writes are closed.
 */
export function readsOnly(path: string, madeFromSources: boolean): boolean {
  if (madeFromSources && path === "consents/check") return false;
  return READING.test(path);
}

function maintenance(): Response {
  const message =
    "Changes are paused for a few minutes while your organisation's sharing settings are being moved. Try again in a few minutes.";
  return new Response(
    JSON.stringify({ success: false, error: { code: "MAINTENANCE", message } }),
    {
      status: 503,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "Retry-After": "120",
      },
    },
  );
}

/** Throws in a writing request while the writes of this organisation are closed. */
export async function assertRouteMayWrite(
  organisationId: string,
): Promise<void> {
  const note = current.getStore();
  if (!note?.writes) return;
  note.organisationId = organisationId;
  if (!(await writesClosed(organisationId))) return;
  note.closed = true;
  throw new AccessUnavailableError(
    "Writes are closed while the organisation moves to the access lists.",
  );
}

/**
 * Right before every write of a WRITING request. Between the proof and the save
 * the shared handlers ask the platform and other products, and a departure goes
 * through many things one by one: that can take longer than the closing waits.
 * What was committed before stays, and the answer is the same 503: whoever asks
 * again finds it done. A request that reads is not asked.
 */
export async function assertStillOpen(): Promise<void> {
  const organisationId = current.getStore()?.organisationId;
  if (organisationId !== undefined) await assertRouteMayWrite(organisationId);
}

/** Also `FOR UPDATE`: whoever locks a row is about to write it. No column is called like that. */
const WRITES = /\b(insert|update|delete)\b/i;

/**
 * The transactions of the access routes. One that writes asks right before its
 * first writing statement, and with a no it rolls back as a whole. One that only
 * reads goes on: after a save the shared handlers read the list once more to tell
 * another product who is on it now, and that belongs to the save.
 */
export function routeTransaction(run: RunInTransaction): RunInTransaction {
  return async <T>(work: (sql: SqlExecutor) => Promise<T>): Promise<T> => {
    const note = current.getStore();
    if (!note?.writes) return run(work);
    // Read before the connection is taken: inside, the answer comes from the cache of 5 seconds.
    if (note.organisationId !== undefined)
      await writesClosed(note.organisationId);
    const { afterSave } = note;
    note.afterSave = "no";
    const turn: { asked?: Promise<void> } = {};
    const result = await run(async (sql) => {
      const query = sql.query.bind(sql);
      // The same object: what waits for the commit is kept under it (`after-commit.ts`).
      sql.query = async <R>(text: string, params: readonly unknown[]) => {
        if (WRITES.test(text)) await (turn.asked ??= assertStillOpen());
        return query<R>(text, params);
      };
      const done = await work(sql);
      // A hook may have swallowed the refusal.
      await turn.asked;
      return done;
    });
    if (turn.asked !== undefined) note.afterSave = "saved";
    else if (afterSave === "saved") note.afterSave = "read again";
    return result;
  };
}

/**
 * Before another product is told who is on a list (`products.ts`): it stores
 * that. The one exception is what a save of this request still owes it: exactly
 * one reading transaction lies between the two (`resendCircle` of the package).
 * Before a save the package reads twice or more, so any other order asks.
 */
export async function assertMayTell(organisationId: string): Promise<void> {
  const note = current.getStore();
  if (note?.afterSave === "read again") return;
  if (!(await writesClosed(organisationId))) return;
  if (note?.writes) note.closed = true;
  throw new AccessUnavailableError(
    "Writes are closed while the organisation moves to the access lists.",
  );
}

/**
 * Work a request only starts, for example the deliverer (`onChanged`). It runs
 * on after the answer and for everybody, so it must not carry the note: it would
 * take what this request may still tell for its own, and a refusal of its own
 * would turn the answer of a save that stands into a 503.
 */
export function outsideRequest(start: () => void): () => void {
  return () => current.exit(start);
}

/**
 * The platform's client for the access routes. Making a request and holding one
 * for its answer are writes there, after questions that may take long. Closing
 * one (`decideRequest`) does not ask: its answer is saved here by then.
 */
export function platformMayWrite(
  platform: AccessPlatformClient,
): AccessPlatformClient {
  return {
    ...platform,
    createRequest: async (input, userToken) => {
      await assertStillOpen();
      const answer = await platform.createRequest(input, userToken);
      const note = current.getStore();
      if (answer.ok && note !== undefined) note.standsElsewhere = true;
      return answer;
    },
    claimRequest: async (input, userToken) => {
      await assertStillOpen();
      return platform.claimRequest(input, userToken);
    },
  };
}

type Asked<A extends unknown[], T> = (...input: A) => Promise<T | null>;

/** A proof that names a caller, asked about its organisation right away. */
export function callerMayWrite<A extends unknown[]>(
  prove: Asked<A, Caller>,
): Asked<A, Caller> {
  return async (...input) => {
    const caller = await prove(...input);
    if (caller !== null) await assertRouteMayWrite(caller.organisationId);
    return caller;
  };
}

/** The proofs of the service routes with the same question. */
export function serviceMayWrite(
  service: AccessServiceConfig,
): AccessServiceConfig {
  return {
    ...service,
    serviceToken: async (token) => {
      const from = await service.serviceToken(token);
      if (from !== null) await assertRouteMayWrite(from.organisationId);
      return from;
    },
    personToken: async (token) => {
      const from = await service.personToken(token);
      if (from !== null) await assertRouteMayWrite(from.caller.organisationId);
      return from;
    },
    userToken: callerMayWrite((token: string) => service.userToken(token)),
  };
}

/** The organisation of an offboarding step stands in the body alone; read only behind the platform's key. */
async function organisationOf(request: Request): Promise<string | null> {
  try {
    const { organisationId } = (await request.clone().json()) as {
      organisationId?: unknown;
    };
    return typeof organisationId === "string" ? organisationId : null;
  } catch {
    // No readable body: the handler answers 400.
    return null;
  }
}

export function guarded(
  handlers: RouteHandlers,
  basePath: string,
  /** For routes whose proof is a key of the platform: does this request carry it? */
  bodyNamesOrganisation?: (request: Request) => boolean | Promise<boolean>,
  /** Has the registry a type with `sources`? Then `consents/check` can write (see `readsOnly`). */
  madeFromSources = false,
): RouteHandlers {
  const guard =
    (method: keyof RouteHandlers): RouteHandlers["GET"] =>
    async (request, context) => {
      const path = new URL(request.url).pathname
        .slice(basePath.length + 1)
        .replace(/\/+$/, "");
      const note: Note = {
        writes: method !== "GET" && !readsOnly(path, madeFromSources),
        closed: false,
      };
      return current.run(note, async () => {
        if (
          note.writes &&
          bodyNamesOrganisation !== undefined &&
          (await bodyNamesOrganisation(request))
        ) {
          const organisationId = await organisationOf(request);
          if (organisationId !== null) {
            if (await writesClosed(organisationId)) return maintenance();
            note.organisationId = organisationId;
          }
        }
        const response = await handlers[method](request, context);
        // Asked again, the platform would only refuse the second request.
        const stands = note.standsElsewhere === true && response.ok;
        return note.closed && !stands ? maintenance() : response;
      });
    };
  return {
    GET: guard("GET"),
    POST: guard("POST"),
    PUT: guard("PUT"),
    DELETE: guard("DELETE"),
  };
}
