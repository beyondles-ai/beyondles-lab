import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

import { NextRequest } from "next/server";
import { Client } from "pg";
import { vi } from "vitest";

import { hashApiKey } from "@/lib/api-keys";
import { withAccessTx } from "@/lib/access/executor";
import { withErrorEnvelope, apiJson } from "@/lib/api-errors";
import { API_KEY_PREFIX, LAB_KEY } from "@/lib/lab";
import { ALL_SCOPES } from "@/lib/scopes";
import {
  SERVICE_ERROR_STATUS,
  type ServiceErrorCode,
} from "@/lib/service-errors";
import { __resetOboDoorForTests } from "@/lib/tool-door/obo-door";
import type { FunctionEntry } from "@/server/functions.manifest";
import { FUNCTIONS } from "@/server/functions.manifest";
import { openMachineDoor } from "@/server/machine-door";
import * as keyActions from "@/server/actions/api-keys";
import * as noteActions from "@/server/actions/notes";
import * as sectionActions from "@/server/actions/note-sections";
import { countVisibleNotes } from "@/server/services/notes";
import * as expireRoute from "@/app/api/v1/worker/expire-notes/route";
import * as notesRoute from "@/app/api/v1/notes/route";
import * as noteRoute from "@/app/api/v1/notes/[noteId]/route";
import * as summariseRoute from "@/app/api/v1/notes/[noteId]/summarise/route";
import * as sectionsRoute from "@/app/api/v1/notes/[noteId]/sections/route";
import * as sectionRoute from "@/app/api/v1/notes/[noteId]/sections/[sectionId]/route";
import { POST as mcpRoute } from "@/app/api/mcp/route";
import DashboardPage from "@/app/(app)/page";
import NotesPage from "@/app/(app)/notes/page";
import NotePage from "@/app/(app)/notes/[noteId]/page";
import SectionPage from "@/app/(app)/notes/sections/[sectionId]/page";
import SettingsPage from "@/app/(app)/settings/page";
import PublicNotePage from "@/app/p/[id]/page";

import type { Actor, Cast, LeakWorld, ThingRef } from "../access-kit";
import {
  COMPANY_KEY_ID,
  ORG1,
  ORG2,
  PERSONAL_KEY_ID,
} from "../access-kit/actors";
import { APP } from "../db/access-world";
import { ACCESS_TABLES } from "../db/seed";
import { signToken } from "../support/on-behalf";
import { renderPage } from "../support/render-page";
import { playPlatform, sessionToken, type PlayedPlatform } from "./platform";

/**
 * This Lab for the leak suite. Everybody comes through the door he uses in real
 * life: a person through the pages and the server actions with his Suite cookie,
 * a key and a token through `/api/v1` or through `/api/mcp`. Nothing of the Lab
 * is replaced; the Suite and the platform are played at the network.
 */

/** The Suite cookie of the page that is being served right now. `next/headers` is mocked to read it. */
export const cookie = new AsyncLocalStorage<string | null>();

export interface Reply {
  status: number;
  body: unknown;
}

/**
 * The kit reads the scopes from the manifest. The key form offers `ALL_SCOPES`, and
 * a door may open for one that no function names (contract 24z.14 c). So whoever
 * may do everything carries both here.
 */
const withKeyForm = (scopes: readonly string[]): string[] => [
  ...new Set([...scopes, ...ALL_SCOPES]),
];
const MAY_DO_EVERYTHING = [PERSONAL_KEY_ID, COMPANY_KEY_ID];

/** One call for the record of the suite's own checks. */
export interface Call extends Reply {
  fn: string;
  actor: string;
}

type Handler = (request: Request, context: unknown) => Promise<Response>;

/** The token door counts 1,200 calls a minute for one product, for real. The suite makes more. */
const FORGET_AFTER = 400;

async function route(request: Request): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (pathname === "/api/v1/worker/expire-notes")
    return expireRoute.POST(request);
  const found =
    /^\/api\/v1\/notes(?:\/([^/]+))?(?:\/(sections|summarise)(?:\/([^/]+))?)?$/.exec(
      pathname,
    );
  if (!found)
    throw new Error(
      `the leak suite knows no route ${request.method} ${pathname}`,
    );
  const [, noteId, part, sectionId] = found;
  const file =
    part === "summarise"
      ? summariseRoute
      : sectionId
        ? sectionRoute
        : part
          ? sectionsRoute
          : noteId
            ? noteRoute
            : notesRoute;
  return (file as unknown as Record<string, Handler>)[request.method](request, {
    params: Promise.resolve({ noteId, sectionId }),
  });
}

const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

/** Where a page or an action sent the person, as a status. The address itself holds the id he asked for. */
function elsewhere(error: unknown): Reply {
  const digest = String((error as { digest?: unknown } | null)?.digest ?? "");
  if (digest.startsWith("NEXT_HTTP_ERROR_FALLBACK;404"))
    return { status: 404, body: "not found" };
  if (!digest.startsWith("NEXT_REDIRECT")) throw error;
  const to = digest.split(";").slice(2, -2).join(";");
  if (to.startsWith("/kein-zugriff") || to === "/")
    return { status: 403, body: "no access" };
  if (/^https?:/.test(to)) return { status: 401, body: "sign in" };
  const code = new URL(to, APP).searchParams.get("error");
  if (code === null) return { status: 200, body: { to } };
  return {
    status:
      code === "access_unavailable"
        ? 503
        : (SERVICE_ERROR_STATUS[code as ServiceErrorCode] ?? 500),
    body: { code },
  };
}

async function page(render: () => Promise<React.ReactNode>): Promise<Reply> {
  try {
    return { status: 200, body: await renderPage(render()) };
  } catch (error) {
    return elsewhere(error);
  }
}

function form(values: Record<string, string>): FormData {
  const data = new FormData();
  for (const [name, value] of Object.entries(values)) data.set(name, value);
  return data;
}

const send = async (action: () => Promise<unknown>): Promise<Reply> => {
  try {
    return { status: 200, body: await action() };
  } catch (error) {
    return elsewhere(error);
  }
};

export interface LabWorld extends LeakWorld {
  calls: Call[];
  /** Which note a section lies in. */
  noteOf: Map<string, string>;
  /** Every note that was made, by organisation. */
  notes: Map<string, string[]>;
  platform(): PlayedPlatform;
  /** The scopes the tokens were signed with, one line for each set. */
  tokenScopes: Set<string>;
  close(): Promise<void>;
}

export function labWorld(url: string, machines: "rest" | "mcp"): LabWorld {
  const client = new Client({ connectionString: url });
  const connected = client.connect();
  const calls: Call[] = [];
  const noteOf = new Map<string, string>();
  const notes = new Map<string, string[]>();
  const tokenScopes = new Set<string>();
  let played: PlayedPlatform;
  let tokens = 0;

  const plainKey = (id: string) => `${API_KEY_PREFIX}leak_${id}`;

  function proof(actor: Actor): Record<string, string> {
    const { signIn } = actor;
    if (signIn.kind === "personal-key" || signIn.kind === "company-key")
      return { "x-api-key": plainKey(signIn.keyId) };
    if (signIn.kind !== "token") return {};
    tokens += 1;
    if (tokens % FORGET_AFTER === 0) __resetOboDoorForTests();
    const { typ, cp, org, sub, agt, via, cap, owner, reach, thing } =
      signIn.claims;
    // The kit gives a token every scope or none.
    const scp = signIn.claims.scp && withKeyForm(signIn.claims.scp);
    if (scp !== undefined) tokenScopes.add(scp.join(" "));
    // Who starts a chat or a run always says which one it is.
    const run = via === undefined && cap === undefined ? undefined : "leak-run";
    const extra = Object.fromEntries(
      Object.entries({ via, cap, owner, reach, thing, run }).filter(
        ([, value]) => value !== undefined,
      ),
    );
    return {
      authorization: `Bearer ${signToken({
        aud: LAB_KEY,
        typ,
        cp,
        org,
        sub,
        agt: agt as never,
        extra,
        // The platform writes a scope with its product in front.
        scp: scp?.map((scope) => `${LAB_KEY}:${scope}`),
      })}`,
    };
  }

  const request = (
    address: string,
    actor: Actor,
    method = "GET",
    body?: unknown,
  ) =>
    new NextRequest(`${APP}${address}`, {
      method,
      headers: {
        ...proof(actor),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  /** What a person does in the browser. */
  function onScreen(
    fn: string,
    actor: Actor,
    params: Record<string, string>,
  ): Promise<Reply> {
    const search = Promise.resolve({});
    const { noteId = "", sectionId = "" } = params;
    switch (fn) {
      case "countVisibleNotes":
        return page(DashboardPage);
      case "listNotes":
        return page(() => NotesPage({ searchParams: search }));
      case "listNoteSections":
      case "getNote":
        return page(() =>
          NotePage({
            params: Promise.resolve({ noteId }),
            searchParams: search,
          }),
        );
      case "getNoteSection":
        return section(sectionId);
      case "listApiKeys":
        return page(() => SettingsPage({ searchParams: search }));
      case "createNote":
        return send(() => noteActions.createNoteAction(form(params)));
      case "updateNote":
        return send(() => noteActions.updateNoteAction(form(params)));
      case "deleteNote":
        return send(() => noteActions.deleteNoteAction(form(params)));
      case "summariseNote":
        return summary(params);
      case "createNoteSection":
        return send(() => sectionActions.createNoteSectionAction(form(params)));
      case "updateNoteSection":
        return send(() => sectionActions.updateNoteSectionAction(form(params)));
      case "deleteNoteSection":
        return send(() => sectionActions.deleteNoteSectionAction(form(params)));
      case "createApiKey":
        return send(() => keyActions.createApiKeyAction(form(params)));
      case "revokeApiKey":
        return send(() => keyActions.revokeApiKeyAction(form(params)));
      case "expireNotes":
        // No page leads there. He can still point his browser, signed in as he is, at the route.
        return byProgram(FUNCTIONS.expireNotes, actor, params);
      default:
        throw new Error(
          `the leak suite does not know how a person calls ${fn}`,
        );
    }
  }

  /** The address of a section leads to its note for everybody who sees that one. The browser follows. */
  async function section(sectionId: string): Promise<Reply> {
    const first = await page(() =>
      SectionPage({
        params: Promise.resolve({ sectionId }),
        searchParams: Promise.resolve({}),
      }),
    );
    const to = (first.body as { to?: string } | null)?.to;
    if (to === undefined) return first;
    const noteId = decodeURIComponent(
      new URL(to, APP).pathname.split("/")[2] ?? "",
    );
    return page(() =>
      NotePage({
        params: Promise.resolve({ noteId }),
        searchParams: Promise.resolve({}),
      }),
    );
  }

  async function summary(params: Record<string, string>): Promise<Reply> {
    const answer = await send(() =>
      noteActions.summariseNoteAction(null, form(params)),
    );
    const code = (answer.body as { error?: ServiceErrorCode } | null)?.error;
    return code === undefined
      ? answer
      : { status: SERVICE_ERROR_STATUS[code] ?? 500, body: { code } };
  }

  async function byProgram(
    entry: FunctionEntry,
    actor: Actor,
    params: Record<string, string>,
  ): Promise<Reply> {
    const { rest } = entry;
    if ("excluded" in rest) return { status: 404, body: null };
    const { noteId = "", sectionId = "", ...fields } = params;
    const path = rest.path
      .replace("{noteId}", noteId)
      .replace("{sectionId}", sectionId);
    const body =
      "body" in rest && rest.body !== undefined
        ? {
            ...fields,
            ...("dryRun" in fields ? { olderThanDays: 30, dryRun: true } : {}),
          }
        : undefined;
    const response = await route(request(path, actor, rest.method, body));
    return { status: response.status, body: parsed(await response.text()) };
  }

  async function byTool(
    entry: FunctionEntry,
    actor: Actor,
    params: Record<string, string>,
  ): Promise<Reply> {
    if ("excluded" in entry.mcp) return { status: 404, body: null };
    const message = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: entry.mcp.tool, arguments: params },
    };
    const response = await mcpRoute(
      request("/api/mcp", actor, "POST", message),
    );
    const answer = parsed(await response.text()) as {
      result?: { isError?: boolean; content: { text: string }[] };
    };
    if (answer.result === undefined)
      return { status: response.status, body: answer };
    const text = answer.result.content.map((one) => one.text).join("\n");
    if (answer.result.isError !== true)
      return { status: 200, body: parsed(text) };
    return {
      status: Number(/\(HTTP (\d{3})\)/.exec(text)?.[1] ?? 500),
      body: text,
    };
  }

  async function answer(
    id: string,
    actor: Actor,
    params: Record<string, string>,
  ): Promise<Reply> {
    const entry = (FUNCTIONS as Record<string, FunctionEntry>)[
      id
    ] as FunctionEntry;
    if (id === "getPublicNote")
      return page(() =>
        PublicNotePage({
          params: Promise.resolve({ id: params.noteId ?? "" }),
        }),
      );
    const { signIn } = actor;
    if (signIn.kind === "session")
      return cookie.run(
        sessionToken(signIn.userId, signIn.organisationId),
        () => onScreen(id, actor, params),
      );
    if (id === "countVisibleNotes") {
      // No machine door leads to this figure. The rule behind it is asked all the same, with the caller the door builds.
      const response = await withErrorEnvelope(async () =>
        apiJson({
          count: await countVisibleNotes(
            await openMachineDoor(
              request("/api/v1/notes", actor),
              "countVisibleNotes",
            ),
          ),
        }),
      );
      return { status: response.status, body: await response.json() };
    }
    return machines === "mcp"
      ? byTool(entry, actor, params)
      : byProgram(entry, actor, params);
  }

  return {
    calls,
    noteOf,
    notes,
    tokenScopes,
    platform: () => played,
    database: () => (work) => withAccessTx((sql) => work(sql)),

    async prepare(cast: Cast) {
      await connected;
      for (const id of cast.organisations) {
        for (const table of ACCESS_TABLES)
          await client.query(
            `DELETE FROM ${table} WHERE organisation_id = $1`,
            [id],
          );
        await client.query(`DELETE FROM organisations WHERE id = $1`, [id]);
        await client.query(
          `INSERT INTO organisations (id, slug, name, "updatedAt") VALUES ($1, 'leak', 'Leak', now())`,
          [id],
        );
        notes.set(id, []);
      }
      const keys = [
        ...cast.personalKeys.map((key) => ({
          ...key,
          kind: "USER",
          by: key.userId as string | null,
        })),
        ...cast.companyKeys.map((key) => ({
          ...key,
          kind: "WORKER",
          by: null,
        })),
      ];
      for (const { id, organisationId, scopes, kind, by } of keys) {
        await client.query(
          `INSERT INTO api_keys (id, name, "keyHash", "organisationId", "createdByUserId", kind, scopes) VALUES ($1, 'leak', $2, $3, $4, $5::"ApiKeyKind", $6)`,
          [
            id,
            hashApiKey(plainKey(id)),
            organisationId,
            by,
            kind,
            MAY_DO_EVERYTHING.includes(id) ? withKeyForm(scopes) : scopes,
          ],
        );
      }
      played = playPlatform(cast, route);
      vi.stubGlobal("fetch", played.fetch);
    },

    async create(type, _owner, state) {
      await connected;
      const id = randomUUID();
      const marker = `marker-${randomUUID()}`;
      const { organisationId } = state;
      if (type === "note") {
        await client.query(
          `INSERT INTO notes (id, "organisationId", title, body, "updatedAt") VALUES ($1, $2, $3, $4, now())`,
          [id, organisationId, marker, `The text of ${marker}`],
        );
        notes.get(organisationId)?.push(id);
      } else {
        const noteId = (state.parent as ThingRef).id;
        noteOf.set(id, noteId);
        await client.query(
          `INSERT INTO note_sections (id, "organisationId", "noteId", title, body, "updatedAt") VALUES ($1, $2, $3, $4, $5, now())`,
          [id, organisationId, noteId, marker, `The text of ${marker}`],
        );
      }
      return { id, marker };
    },

    params(fn, ref): Record<string, string> {
      const { access } = fn;
      const ids: Record<string, string> = {};
      if (ref.type === "note") ids.noteId = ref.id;
      // The address of a section holds its note as well. Nobody's section lies in nobody's note.
      if (ref.type === "note_section")
        Object.assign(ids, {
          sectionId: ref.id,
          noteId: noteOf.get(ref.id) ?? randomUUID(),
        });
      if (fn.id === "expireNotes") return { dryRun: "yes" };
      if (fn.id === "createApiKey") return { name: "a key of the leak suite" };
      if (fn.id === "revokeApiKey") return { keyId: randomUUID() };
      const writesText =
        access?.kind === "create" || fn.id.startsWith("update");
      return {
        ...ids,
        ...(writesText
          ? { title: "written by the leak suite", body: "x" }
          : {}),
      };
    },

    async call(fn, actor, params) {
      const reply = await answer(fn.id, actor, params);
      calls.push({ ...reply, fn: fn.id, actor: actor.name });
      return reply;
    },

    async close() {
      for (const id of [ORG1, ORG2]) {
        for (const table of ACCESS_TABLES)
          await client.query(
            `DELETE FROM ${table} WHERE organisation_id = $1`,
            [id],
          );
        await client.query(`DELETE FROM organisations WHERE id = $1`, [id]);
      }
      await client.end();
    },
  };
}
