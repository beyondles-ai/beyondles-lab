/**
 * The one client of a product for the doors of Beyondles Connections that a THING of the product
 * uses (access-core contract, 12.4 and 24z.21 i): one named connection, one tool call, and the
 * question whether a person may use a connection. The answers it reads are the ones of
 * `docs/PRODUCT-DOORS.md`, section 3, in beyondles-connections.
 *
 * Who calls is in the token alone. `asThing` speaks for a thing of the calling product and takes no
 * person; a job without a person works through the slot of its thing, and the owner's consent
 * decides. There is no list for a thing on purpose: Connections never lists what somebody has only
 * in a slot. The product keeps the id of the connection in its slot and asks by id.
 *
 * `personMayUse` only answers, it calls no tool. Its answer is for the product's server: `userId` is
 * the stored starter or the person of the session, never a member of a request, or a colleague could
 * ask what somebody else may use.
 *
 * No path comes from outside, and an id must be a uuid: `encodeURIComponent` leaves `..` as it is,
 * which would be another door with the token of the thing. An error carries no id, no name and
 * nothing the provider said. Nothing is logged here.
 *
 * Node runtime only, never in a browser bundle.
 */
import { OnBehalfError, type OnBehalfClient, type OnBehalfTokenRequestAny } from "./on-behalf";
import { ON_BEHALF_UUID } from "./on-behalf-run";

const AUDIENCE = "connections";
const LIST_PATH = "/api/service/connections";
const READ_TIMEOUT_MS = 10_000;
const CALL_TIMEOUT_MS = 30_000;
/** Above this a timer of Node fires at once. */
const MAX_TIMEOUT_MS = 2_147_483_647;

export type ConnectionsErrorKind =
  /** The owner ended the consent for this slot. The connection lives on. */
  | "consent_ended"
  /** The owner himself has to sign in after a hand-over. It works for everybody else on the list. */
  | "sign_in_again"
  /** The connection is gone. The only kind on which copies of its data may be deleted. */
  | "disconnected"
  /** The sign-in no longer works or lacks a permission: somebody has to connect again. */
  | "broken"
  /** Unknown, or nothing the caller has a way to. Nobody learns which. */
  | "not_found"
  /** The caller, the product, the consent or the token does not cover this. */
  | "not_allowed"
  | "rate_limited"
  /** The provider, or the tool, answered with an error. */
  | "provider"
  /** The request itself is wrong. With status 0 it was never sent. */
  | "invalid"
  /** No answer, or none this build can read. Says nothing about the connection. */
  | "unavailable";

const MESSAGES: Record<ConnectionsErrorKind, string> = {
  consent_ended: "The owner of this connection has ended the consent for this use.",
  sign_in_again: "The owner of this connection has to sign in first.",
  disconnected: "This connection has been disconnected.",
  broken: "This connection has to be signed in again.",
  not_found: "The connection was not found.",
  not_allowed: "This use of the connection is not allowed.",
  rate_limited: "Too many requests right now.",
  provider: "The provider of this connection answered with an error.",
  invalid: "The request to Beyondles Connections is not valid.",
  unavailable: "Beyondles Connections gave no answer that can be used.",
};

export interface ConnectionsErrorFacts {
  status?: number;
  retryAfterMs?: number | null;
  retryable?: boolean;
  mediaId?: string | null;
}

export class ConnectionsError extends Error {
  readonly kind: ConnectionsErrorKind;
  /** HTTP status of the door, or of the platform when it gave no token. 0 = no answer, or never sent. */
  readonly status: number;
  /**
   * The code of the answer, else a word of this client: `BAD_ID`, `BAD_INPUT`, `BAD_ADDRESS`,
   * `BAD_RESPONSE`, `REDIRECT`, `TIMEOUT`, `ABORTED`, `NETWORK`, `tool_error`, `HTTP_<status>`.
   */
  readonly code: string;
  readonly retryAfterMs: number | null;
  /**
   * The same call may be sent again later, and nothing can happen twice. After a tool call was sent
   * and no clear answer came it is `false`: the post may be out.
   */
  readonly retryable: boolean;
  /** Only with the code `media_processing`: the uploaded file, to be named in the next attempt. */
  readonly mediaId: string | null;

  constructor(kind: ConnectionsErrorKind, code: string, facts: ConnectionsErrorFacts = {}) {
    super(MESSAGES[kind]);
    this.name = "ConnectionsError";
    this.kind = kind;
    this.code = code;
    this.status = facts.status ?? 0;
    this.retryAfterMs = facts.retryAfterMs ?? null;
    this.retryable = facts.retryable ?? false;
    this.mediaId = facts.mediaId ?? null;
  }
}

/** A connection as the door shows it. For a thing with a slot it says nothing about whose it is. */
export interface ServiceConnectionAnswerConnection {
  id: string;
  /** Key of the connector, for example `linkedin`. */
  connector: string;
  name: string;
  status: "active" | "broken";
  capabilities: string[];
  notGranted: string[];
  missingScopes: string[];
  /** The owner has to sign in himself; everybody else uses the connection as before. */
  awaitsOwnerSignIn: boolean;
  account: {
    label: string | null;
    expiresAt: string | null;
    kind: "person" | "page" | null;
    page: { urn: string; name: string } | null;
    pages: { urn: string; name: string }[];
  };
}

export interface ServiceConnectionAnswerTool {
  name: string;
  title: string;
  /** `null` for the rules and the guide of the connection. */
  capability: string | null;
  readOnly: boolean;
  destructive: boolean;
  idempotent: boolean;
  /** `false` when the connection was not granted what the tool needs. */
  available: boolean;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** `GET /api/service/connections/:id`, as received. Through a slot the tools are the ones the consent allows. */
export interface ServiceConnectionAnswer {
  connection: ServiceConnectionAnswerConnection;
  tools: ServiceConnectionAnswerTool[];
  instructions: string;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface ConnectionsClientConfig {
  /** `CONNECTIONS_URL` of THIS environment: https, or http on this computer. */
  baseUrl: string;
  /** The product's token client (`createOnBehalfClient`). Its service key names the product. */
  tokens: OnBehalfClient;
  fetchImpl?: FetchLike;
}

export interface ConnectionsThing {
  organisationId: string;
  /** A thing of the calling product, from its own rows. */
  thing: { type: string; id: string };
  /** For example `["connections:read", "connections:send"]`. */
  scopes: readonly string[];
}

export interface ConnectionsAsThing {
  get(connectionId: string, options?: { timeoutMs?: number }): Promise<ServiceConnectionAnswer>;
  /** The data of the tool's answer. Nothing is repeated here except after a refused token. */
  call<T>(
    connectionId: string,
    tool: string,
    args: Record<string, unknown>,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T>;
}

export interface ConnectionsClient {
  asThing(input: ConnectionsThing): ConnectionsAsThing;
  /**
   * May this person use these connections himself? One answer per asked id. Unknown, foreign and not
   * allowed are the same `"no"`. Throws when nobody can tell, which is never a `"no"`.
   */
  personMayUse(input: { organisationId: string; userId: string; ids: readonly string[] }): Promise<ReadonlyMap<string, "use" | "no">>;
}

/* ------------------------------------------------------------------ reading */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Codes go into logs, so only a plain word passes. */
const CODE = /^[A-Za-z0-9_]{1,64}$/;
const MEDIA_ID = /^[\x21-\x7e]{1,300}$/;

function codeOr(value: unknown, fallback: string): string {
  return typeof value === "string" && CODE.test(value) ? value : fallback;
}

function retryAfterOf(response: Response): number | null {
  const value = response.headers.get("retry-after")?.trim();
  if (!value) return null;
  if (/^\d{1,9}$/.test(value)) return Number(value) * 1000;
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}

/** The reason of a refusal about the connection, only from the two codes that carry one. */
function reasonOf(status: number, code: unknown, fields: unknown): ConnectionsErrorKind | null {
  if (!Array.isArray(fields)) return null;
  const says = (reason: string) =>
    fields.some((field) => isRecord(field) && field["path"] === "connection" && field["message"] === reason);
  if (status === 404 && code === "not_found") {
    if (says("consent_ended")) return "consent_ended";
    if (says("disconnected")) return "disconnected";
  }
  if (status === 409 && code === "conflict") {
    if (says("broken")) return "broken";
    if (says("disconnected")) return "disconnected";
    if (says("sign_in_again")) return "sign_in_again";
  }
  return null;
}

/** The codes that say more than their status. `true` = nothing ran, or the door keeps it from running twice. */
const KIND_OF_CODE: Readonly<Record<string, readonly [ConnectionsErrorKind, boolean]>> = {
  connector_auth: ["broken", false],
  connector_scope_missing: ["broken", false],
  connector_error: ["provider", false],
  connector_not_found: ["provider", false],
  media_processing: ["provider", true],
  media_failed: ["provider", false],
  publish_in_progress: ["provider", true],
  publish_outcome_unknown: ["provider", false],
  idempotency_key_reused: ["invalid", false],
  token_check_unavailable: ["unavailable", true],
  ACCESS_UNAVAILABLE: ["unavailable", true],
  MAINTENANCE: ["unavailable", true],
};

/** `reading`: the request changed nothing, so an unclear answer may be asked for again. */
function refusalOf(response: Response, body: unknown, reading: boolean): ConnectionsError {
  const { status } = response;
  const error = isRecord(body) && isRecord(body["error"]) ? body["error"] : null;
  const code = codeOr(error?.["code"], `HTTP_${status}`);
  const retryAfterMs = retryAfterOf(response);
  const make = (kind: ConnectionsErrorKind, retryable: boolean): ConnectionsError => {
    const details = code === "media_processing" && isRecord(error?.["details"]) ? error["details"] : {};
    const mediaId = details["mediaId"];
    return new ConnectionsError(kind, code, {
      status,
      retryAfterMs,
      retryable,
      mediaId: typeof mediaId === "string" && MEDIA_ID.test(mediaId) ? mediaId : null,
    });
  };

  const reason = reasonOf(status, code, error?.["fields"]);
  if (reason) return make(reason, false);
  const known = Object.hasOwn(KIND_OF_CODE, code) ? KIND_OF_CODE[code] : undefined;
  if (known) return make(...known);
  if (status === 429) return make("rate_limited", true);
  if (status === 401 || status === 402 || status === 403) return make("not_allowed", false);
  // Without the door's own word a 404 is a wrong address or a proxy, not a missing connection.
  if (status === 404 && code === "not_found") return make("not_found", false);
  if (status === 400 || status === 413) return make("invalid", false);
  return make("unavailable", reading);
}

/** Why the platform gave no token. Nothing was sent to Connections, so nothing can have happened there. */
function tokenRefusalOf(error: unknown): ConnectionsError {
  if (!(error instanceof OnBehalfError)) return new ConnectionsError("unavailable", "NETWORK", { retryable: true });
  const { status } = error;
  const code = codeOr(error.code, `HTTP_${status}`);
  if (status === 400 || code === "BAD_REQUEST") return new ConnectionsError("invalid", code, { status });
  if (status === 403 || status === 404) return new ConnectionsError("not_allowed", code, { status });
  if (status === 429) return new ConnectionsError("rate_limited", code, { status, retryable: true });
  // Any other 4xx is a wrong key or address of this server, which a repetition does not mend.
  return new ConnectionsError("unavailable", code, { status, retryable: status < 400 || status >= 500 });
}

const unreadable = (retryable: boolean, status = 200) => new ConnectionsError("unavailable", "BAD_RESPONSE", { status, retryable });

function readConnection(body: unknown, id: string): ServiceConnectionAnswer {
  const connection = isRecord(body) ? body["connection"] : undefined;
  if (
    !isRecord(body) ||
    !isRecord(connection) ||
    connection["id"] !== id ||
    typeof connection["connector"] !== "string" ||
    (connection["status"] !== "active" && connection["status"] !== "broken") ||
    typeof connection["awaitsOwnerSignIn"] !== "boolean" ||
    !Array.isArray(body["tools"]) ||
    typeof body["instructions"] !== "string"
  ) {
    throw unreadable(true);
  }
  return body as unknown as ServiceConnectionAnswer;
}

/** `structuredContent`, else the JSON of the first text part. */
function readToolResult(body: unknown): unknown {
  const result = isRecord(body) ? body["result"] : undefined;
  if (!isRecord(result)) throw unreadable(false);
  if (result["isError"] === true) throw new ConnectionsError("provider", "tool_error", { status: 200 });
  if (result["structuredContent"] !== undefined) return result["structuredContent"];
  const parts: unknown[] = Array.isArray(result["content"]) ? result["content"] : [];
  const text = parts.find((part): part is Record<string, unknown> => isRecord(part) && part["type"] === "text")?.["text"];
  if (typeof text !== "string") throw unreadable(false);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw unreadable(false);
  }
}

/** The usable connections of a person by id. One row nobody can read makes the whole answer worthless. */
function readList(body: unknown): Map<string, Record<string, unknown>> {
  const list = isRecord(body) ? body["connections"] : undefined;
  if (!Array.isArray(list)) throw unreadable(true);
  const rows = new Map<string, Record<string, unknown>>();
  for (const row of list as unknown[]) {
    if (!isRecord(row) || typeof row["id"] !== "string") throw unreadable(true);
    rows.set(row["id"].toLowerCase(), row);
  }
  return rows;
}

/** Does the connection wait for the sign-in of exactly this person? His own call would answer 409. */
function waitsFor(row: Record<string, unknown>, userId: string): boolean {
  const waits = row["awaitsOwnerSignIn"];
  if (waits === false) return false;
  const access = row["access"];
  if (waits !== true || !isRecord(access)) throw unreadable(true);
  const owner = access["owner"];
  if (owner !== null && typeof owner !== "string") throw unreadable(true);
  return owner !== null && owner.toLowerCase() === userId;
}

/* ------------------------------------------------------------------ sending */

function uuidOf(value: unknown): string {
  const id = typeof value === "string" ? value.toLowerCase() : "";
  if (!ON_BEHALF_UUID.test(id)) throw new ConnectionsError("invalid", "BAD_ID");
  return id;
}

const badInput = () => new ConnectionsError("invalid", "BAD_INPUT");

/** A name under `.localhost`: no label is empty, and a dot at the end is another name. */
const UNDER_LOCALHOST = /^(?:[^.]+\.)+localhost$/;

/** The address without a trailing slash. Plain http would send the token in clear text, so only to this computer. */
function baseUrlOf(value: string): string {
  let url: URL | null = null;
  try {
    url = new URL(value);
  } catch {
    // Refused below. The address is not repeated: it may hold a password.
  }
  const local = url !== null && (["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || UNDER_LOCALHOST.test(url.hostname));
  const secure = url?.protocol === "https:" || (url?.protocol === "http:" && local);
  if (!url || !secure || url.username || url.password || url.search || url.hash) {
    throw new ConnectionsError("invalid", "BAD_ADDRESS");
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

interface DoorRequest {
  token: OnBehalfTokenRequestAny;
  path: string;
  /** The body of a tool call. Without it the request only reads. */
  call?: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

export function createConnectionsClient(config: ConnectionsClientConfig): ConnectionsClient {
  const base = baseUrlOf(config.baseUrl);
  const { tokens } = config;
  const doFetch: FetchLike = config.fetchImpl ?? ((input, init) => fetch(input, init));

  /**
   * One request. The time limit covers the whole of it, the second attempt included. A refused token
   * is dropped and asked for once more, also for a tool call: with a refused token nothing ran.
   */
  async function ask(request: DoorRequest): Promise<unknown> {
    const { timeoutMs, call } = request;
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) throw badInput();
    const reading = call === undefined;
    const limit = AbortSignal.timeout(timeoutMs);
    const signal = request.signal ? AbortSignal.any([request.signal, limit]) : limit;
    const silent = (retryable: boolean) =>
      new ConnectionsError("unavailable", request.signal?.aborted ? "ABORTED" : limit.aborted ? "TIMEOUT" : "NETWORK", { retryable });

    const send = async (): Promise<Response> => {
      let token: string;
      try {
        token = await tokens.getToken(request.token);
      } catch (error) {
        throw tokenRefusalOf(error);
      }
      if (signal.aborted) throw silent(true);
      try {
        return await doFetch(`${base}${request.path}`, {
          method: reading ? "GET" : "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
            // Asks for a provider's 404 as one. Else it is a 502, whose body a proxy replaces.
            ...(reading ? {} : { "Content-Type": "application/json", "X-Connector-Not-Found": "404" }),
          },
          ...(reading ? {} : { body: call }),
          cache: "no-store",
          // A redirect is a login page and not the door; the token must not follow it.
          redirect: "manual",
          signal,
        });
      } catch {
        throw silent(reading);
      }
    };

    let response = await send();
    if (response.status === 401) {
      tokens.forget(request.token);
      response = await send();
    }
    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      throw new ConnectionsError("unavailable", "REDIRECT", { status: response.status, retryable: reading });
    }
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      if (signal.aborted) throw silent(reading);
    }
    if (!response.ok) throw refusalOf(response, body, reading);
    return body;
  }

  return {
    asThing(input) {
      // Member by member and copied now: whatever else an untyped caller hands in, a person for
      // example, stays out, and a later change of the object changes nobody's identity.
      const { organisationId } = input;
      const thing = { type: input.thing.type, id: input.thing.id };
      const scopes = [...input.scopes];
      const token = (): OnBehalfTokenRequestAny => ({
        type: "thing",
        audience: AUDIENCE,
        organisationId: uuidOf(organisationId),
        thing,
        scopes,
      });
      return {
        async get(connectionId, options = {}) {
          const id = uuidOf(connectionId);
          const body = await ask({ token: token(), path: `${LIST_PATH}/${id}`, timeoutMs: options.timeoutMs ?? READ_TIMEOUT_MS });
          return readConnection(body, id);
        },
        async call<T>(
          connectionId: string,
          tool: string,
          args: Record<string, unknown>,
          options: { timeoutMs?: number; signal?: AbortSignal } = {},
        ): Promise<T> {
          const id = uuidOf(connectionId);
          if (typeof tool !== "string" || tool === "" || !isRecord(args)) throw badInput();
          let call: string;
          try {
            call = JSON.stringify({ tool, arguments: args });
          } catch {
            throw badInput();
          }
          const body = await ask({
            token: token(),
            path: `${LIST_PATH}/${id}/call`,
            call,
            timeoutMs: options.timeoutMs ?? CALL_TIMEOUT_MS,
            ...(options.signal ? { signal: options.signal } : {}),
          });
          return readToolResult(body) as T;
        },
      };
    },

    async personMayUse(input) {
      // Checked before anything is asked: a token without a person speaks for the whole organisation.
      const userId = uuidOf(input.userId);
      const organisationId = uuidOf(input.organisationId);
      const asked = input.ids.map((id) => [id, uuidOf(id)] as const);
      if (asked.length === 0) return new Map();
      const rows = readList(
        // A question about the person, whoever asks it: nothing is done in the person's name.
        await ask({ token: { audience: AUDIENCE, organisationId, userId, origin: "person" }, path: `${LIST_PATH}?status=all`, timeoutMs: READ_TIMEOUT_MS }),
      );
      return new Map(
        asked.map(([spelled, id]) => {
          const row = rows.get(id);
          return [spelled, row && !waitsFor(row, userId) ? "use" : "no"];
        }),
      );
    },
  };
}
