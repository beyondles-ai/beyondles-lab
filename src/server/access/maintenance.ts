import "server-only";

import { AsyncLocalStorage } from "node:async_hooks";

import { writesClosed } from "@/lib/access/maintenance";
import {
  AccessUnavailableError,
  type Caller,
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
 * Before every transaction of a WRITING request. Between the proof and the save
 * the shared handlers ask the platform and other products, and a departure goes
 * through many things one by one: that can take longer than the closing waits.
 * What was committed before stays, and the answer is the same 503: whoever asks
 * again finds it done. A request that reads is not asked.
 */
export async function assertStillOpen(): Promise<void> {
  const organisationId = current.getStore()?.organisationId;
  if (organisationId !== undefined) await assertRouteMayWrite(organisationId);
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
        return note.closed ? maintenance() : response;
      });
    };
  return {
    GET: guard("GET"),
    POST: guard("POST"),
    PUT: guard("PUT"),
    DELETE: guard("DELETE"),
  };
}
