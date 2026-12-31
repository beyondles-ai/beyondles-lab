import { TOOL_PREFIX } from "@/lib/lab";
import type { Scope } from "@/lib/scopes";
import type { ToolMarker } from "@/lib/tool-door/markers";

/**
 * The tool catalogue — the ONE truth about what agents can do with this Lab.
 *
 * Every tool maps to exactly one `/api/v1` call. The MCP server never touches
 * the database: it calls the HTTP door with the same `x-api-key`, so tenant
 * separation, access model and error handling apply unchanged. A tool can
 * never see more than an ordinary API caller.
 *
 * Schemas are literal JSON Schema, as they reach the agent. Descriptions are
 * English and say what the tool does for the person, not how it is built.
 *
 * Every tool carries a MARKER (`src/lib/tool-door/markers.ts`): `access`
 * (`read`, `write`, `destructive`), `idempotent`, a title in German and
 * English (verb first), and a `capability` when its effect leaves the
 * organisation through a connected account. Names start with `TOOL_PREFIX`
 * (`src/lib/lab.ts`); `tests/unit/tool-catalog.test.ts` checks the rule.
 *
 * Every tool declares the SCOPES its route needs (the same as the function's
 * entry in `src/server/functions.manifest.ts`; the parity test compares
 * them) and `/api/mcp/describe` shows them. A tool exists for every route
 * the manifest does not exclude. `delete_note` is `destructive` and needs the
 * extra scope `notes:delete`: Beyondles HorAIzon asks a human before it runs.
 * No tool shares a thing, hands it over or erases it for good: that takes a
 * person in the Lab (Dev #453).
 */

export type ToolArguments = Record<string, unknown>;

export interface V1Call {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  path: string;
  body?: unknown;
}

export interface ToolDefinition extends ToolMarker {
  name: string;
  /**
   * Legacy names an older agent may still call (check 35e). Each one is listed
   * in `tools/list` as its own entry titled "<title> (old name)", runs the SAME
   * tool with the same scopes and marker, and never has its own area or scope.
   * Lowercase letters, digits and `_`, unique, never another tool's name.
   */
  aliases?: readonly string[];
  /**
   * Only on an OLD tool kept as its own entry with its own argument shape
   * (not a plain alias): the name of the tool it stands for. It then shares
   * that tool's function, area, scopes and route, and is never a manifest
   * entry of its own (`src/lib/mcp/legacy-tools.ts`, check 35e).
   */
  legacyOf?: string;
  scopes: readonly Scope[];
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
  /** How long the own HTTP door may take. Only for a tool that waits for something slow, such as AI. */
  timeoutMs?: number;
  toCall: (args: ToolArguments) => V1Call;
}

function str(args: ToolArguments, key: string): string | undefined {
  const v = args[key];
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

const NOTE_ID = { type: "string", description: "The note id (uuid)." };
const SECTION_ID = { type: "string", description: "The section id (uuid)." };
const TITLE = { type: "string", minLength: 1, maxLength: 200 };
const BODY = { type: "string", maxLength: 20000 };

const notePath = (args: ToolArguments) => `/api/v1/notes/${encodeURIComponent(str(args, "noteId") ?? "")}`;
const sectionPath = (args: ToolArguments) =>
  `${notePath(args)}/sections/${encodeURIComponent(str(args, "sectionId") ?? "")}`;

/**
 * No tool offers `visibility` any more (Dev #453). An agent that still names it
 * wants a certain circle: it is passed on, so that the service says no instead
 * of quietly making a note for somebody else than he meant.
 */
function askedCircle(args: ToolArguments): Record<string, unknown> {
  const visibility = str(args, "visibility");
  return visibility ? { visibility } : {};
}

/** The fields of a change: only those the agent named. */
function changes(args: ToolArguments): Record<string, unknown> {
  const title = str(args, "title");
  return { ...(title ? { title } : {}), ...(typeof args.body === "string" ? { body: args.body } : {}) };
}

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: `${TOOL_PREFIX}list_notes`,
    scopes: ["read"],
    access: "read",
    idempotent: true,
    title: { de: "Notizen auflisten", en: "List notes" },
    description:
      "List the notes visible to the key's organisation and view, newest first. " +
      "Optional free-text search over title and body.",
    inputSchema: {
      type: "object",
      properties: {
        search: { type: "string", description: "Optional text to search for." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Max rows (default 50)." },
      },
      additionalProperties: false,
    },
    toCall: (args) => {
      const params = new URLSearchParams();
      const search = str(args, "search");
      if (search) params.set("search", search);
      if (typeof args.limit === "number") params.set("limit", String(args.limit));
      const qs = params.toString();
      return { method: "GET", path: `/api/v1/notes${qs ? `?${qs}` : ""}` };
    },
  },
  {
    name: `${TOOL_PREFIX}get_note`,
    scopes: ["read"],
    access: "read",
    idempotent: true,
    title: { de: "Notiz lesen", en: "Read a note" },
    description: "Read one note by id, if the key's view may see it.",
    inputSchema: {
      type: "object",
      properties: { noteId: NOTE_ID },
      required: ["noteId"],
      additionalProperties: false,
    },
    toCall: (args) => ({ method: "GET", path: notePath(args) }),
  },
  {
    name: `${TOOL_PREFIX}create_note`,
    scopes: ["write"],
    access: "write",
    idempotent: false,
    title: { de: "Notiz anlegen", en: "Create a note" },
    description:
      "Create a note. It is private to the person behind the credential; a team agent creates for its " +
      "team, a worker key for the whole organisation. Who else sees it is changed by a person in the " +
      "share dialog of the Lab, never through a tool.",
    inputSchema: {
      type: "object",
      properties: { title: TITLE, body: BODY },
      required: ["title"],
      additionalProperties: false,
    },
    toCall: (args) => ({
      method: "POST",
      path: "/api/v1/notes",
      body: { title: str(args, "title") ?? "", body: typeof args.body === "string" ? args.body : "", ...askedCircle(args) },
    }),
  },
  {
    name: `${TOOL_PREFIX}update_note`,
    scopes: ["write"],
    access: "write",
    idempotent: true,
    title: { de: "Notiz ändern", en: "Change a note" },
    description: "Change the title or text of a note the caller may edit. Pass only the fields to change.",
    inputSchema: {
      type: "object",
      properties: { noteId: NOTE_ID, title: TITLE, body: BODY },
      required: ["noteId"],
      additionalProperties: false,
    },
    toCall: (args) => ({ method: "PATCH", path: notePath(args), body: { ...changes(args), ...askedCircle(args) } }),
  },
  {
    name: `${TOOL_PREFIX}delete_note`,
    scopes: ["write", "notes:delete"],
    access: "destructive",
    idempotent: false,
    title: { de: "Notiz in den Papierkorb legen", en: "Move a note to the trash" },
    description:
      "Move a note to the trash. It disappears for everybody at once, with its sections. A person can " +
      "restore it in the Lab; erasing it for good is for its owner in the Lab, never for a tool. Needs a " +
      "credential with the scope notes:delete.",
    inputSchema: {
      type: "object",
      properties: { noteId: NOTE_ID },
      required: ["noteId"],
      additionalProperties: false,
    },
    toCall: (args) => ({ method: "DELETE", path: notePath(args) }),
  },
  {
    name: `${TOOL_PREFIX}summarise_note`,
    scopes: ["read", "notes:summarise"],
    access: "write",
    idempotent: false,
    title: { de: "Notiz mit KI zusammenfassen", en: "Summarise a note with AI" },
    description:
      "Have a note and the sections the caller sees summarised by AI. Every call spends credits of the " +
      "organisation. The summary is returned and stored nowhere. Needs a credential with the scope notes:summarise.",
    inputSchema: {
      type: "object",
      properties: { noteId: NOTE_ID },
      required: ["noteId"],
      additionalProperties: false,
    },
    timeoutMs: 60_000,
    toCall: (args) => ({ method: "POST", path: `${notePath(args)}/summarise` }),
  },
  {
    name: `${TOOL_PREFIX}list_note_sections`,
    scopes: ["read"],
    access: "read",
    idempotent: true,
    title: { de: "Abschnitte einer Notiz auflisten", en: "List the sections of a note" },
    description: "List the sections of a note the caller sees, oldest first.",
    inputSchema: {
      type: "object",
      properties: { noteId: NOTE_ID },
      required: ["noteId"],
      additionalProperties: false,
    },
    toCall: (args) => ({ method: "GET", path: `${notePath(args)}/sections` }),
  },
  {
    name: `${TOOL_PREFIX}get_note_section`,
    scopes: ["read"],
    access: "read",
    idempotent: true,
    title: { de: "Abschnitt einer Notiz lesen", en: "Read a section of a note" },
    description: "Read one section of a note by id, if the caller sees it.",
    inputSchema: {
      type: "object",
      properties: { noteId: NOTE_ID, sectionId: SECTION_ID },
      required: ["noteId", "sectionId"],
      additionalProperties: false,
    },
    toCall: (args) => ({ method: "GET", path: sectionPath(args) }),
  },
  {
    name: `${TOOL_PREFIX}create_note_section`,
    scopes: ["write"],
    access: "write",
    idempotent: false,
    title: { de: "Abschnitt anlegen", en: "Add a section to a note" },
    description: "Add a section to a note the caller may edit. Whoever sees the note sees the new section.",
    inputSchema: {
      type: "object",
      properties: { noteId: NOTE_ID, title: TITLE, body: BODY },
      required: ["noteId", "title"],
      additionalProperties: false,
    },
    toCall: (args) => ({
      method: "POST",
      path: `${notePath(args)}/sections`,
      body: { title: str(args, "title") ?? "", body: typeof args.body === "string" ? args.body : "" },
    }),
  },
  {
    name: `${TOOL_PREFIX}update_note_section`,
    scopes: ["write"],
    access: "write",
    idempotent: true,
    title: { de: "Abschnitt ändern", en: "Change a section of a note" },
    description: "Change the title or text of a section the caller may edit. Pass only the fields to change.",
    inputSchema: {
      type: "object",
      properties: { noteId: NOTE_ID, sectionId: SECTION_ID, title: TITLE, body: BODY },
      required: ["noteId", "sectionId"],
      additionalProperties: false,
    },
    toCall: (args) => ({ method: "PATCH", path: sectionPath(args), body: changes(args) }),
  },
  {
    name: `${TOOL_PREFIX}delete_note_section`,
    scopes: ["write", "notes:delete"],
    access: "destructive",
    idempotent: false,
    title: { de: "Abschnitt in den Papierkorb legen", en: "Move a section to the trash" },
    description:
      "Move a section of a note to the trash. It disappears for everybody at once; a person can restore it " +
      "in the Lab. Needs a credential with the scope notes:delete.",
    inputSchema: {
      type: "object",
      properties: { noteId: NOTE_ID, sectionId: SECTION_ID },
      required: ["noteId", "sectionId"],
      additionalProperties: false,
    },
    toCall: (args) => ({ method: "DELETE", path: sectionPath(args) }),
  },
];

export const TOOLS_BY_NAME = new Map(TOOL_DEFINITIONS.map((t) => [t.name, t]));
export const TOOL_NAMES = TOOL_DEFINITIONS.map((t) => t.name);
