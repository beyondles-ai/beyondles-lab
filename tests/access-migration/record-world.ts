import { readFileSync } from "node:fs";

import type { RunInTransaction } from "@/lib/platform-client/core/access-list";

import {
  RECORD_ROLES,
  type LeakFunction,
  type RecordWorld,
  type ThingRef,
} from "../access-kit";

/**
 * `record`: asks the running Lab over HTTP what its reading routes say, before
 * and after the switch. Every asker is an API key: a key of a person answers in
 * that person's view, a key of the Lab in the view of the organisation, and both
 * are the same rows under the old rule and under the new one.
 *
 * The keys come from a file outside the repository:
 *   { "people": { "owner": "<key>", "team member": null, ... }, "machines": { "worker key": "<key>" } }
 * A role nobody has stands there as null and is written down as missing.
 */
export interface Askers {
  people: Record<string, string | null>;
  machines: Record<string, string>;
}

export function readAskers(file: string): Askers {
  const read = JSON.parse(readFileSync(file, "utf8")) as Partial<Askers>;
  const people = read.people ?? {};
  const forgotten = RECORD_ROLES.filter((role) => people[role] === undefined);
  if (forgotten.length > 0)
    throw new Error(
      `The file of the askers says nothing about: ${forgotten.join(", ")}. Write null for a role nobody has.`,
    );
  return { people, machines: read.machines ?? {} };
}

export function recordWorld(input: {
  labUrl: string;
  askers: Askers;
  transaction: (organisationId: string) => RunInTransaction;
  fetch?: typeof fetch;
  wait?: (ms: number) => Promise<void>;
}): RecordWorld {
  const { askers, transaction } = input;
  const ask = input.fetch ?? fetch;
  const wait =
    input.wait ??
    ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  /** The address of a section names its note. */
  const noteOf = new Map<string, string>();
  const base = input.labUrl.replace(/\/+$/, "");
  return {
    people: askers.people as RecordWorld["people"],
    machines: askers.machines,
    things: (organisationId) =>
      transaction(organisationId)(async (sql) => {
        const notes = await sql.query<{ id: string }>(
          `SELECT id FROM notes WHERE "organisationId" = $1 ORDER BY id`,
          [organisationId],
        );
        const sections = await sql.query<{ id: string; note: string }>(
          `SELECT id, "noteId" AS note FROM note_sections WHERE "organisationId" = $1 ORDER BY id`,
          [organisationId],
        );
        for (const { id, note } of sections) noteOf.set(id, note);
        return {
          note: notes.map(({ id }) => id),
          note_section: sections.map(({ id }) => id),
        };
      }),
    params: (fn: LeakFunction, ref: ThingRef): Record<string, string> =>
      fn.access?.kind === "thing"
        ? { noteId: noteOf.get(ref.id) ?? "none", [fn.access.idParam]: ref.id }
        : {},
    async call(fn, asker, params) {
      const rest = fn.rest as { method?: string; path?: string } | undefined;
      if (rest?.method === undefined || rest.path === undefined)
        throw new Error(`${fn.id} has no route.`);
      const path = rest.path.replace(/\{(\w+)\}/g, (_, name: string) =>
        encodeURIComponent(params[name] ?? "none"),
      );
      const send = () =>
        ask(`${base}${path}`, {
          method: rest.method,
          headers: { "x-api-key": String(asker) },
          redirect: "manual",
        });
      let answer = await send();
      for (let turn = 0; answer.status === 429 && turn < 5; turn += 1) {
        await wait(
          1_000 * Math.min(60, Number(answer.headers.get("retry-after")) || 60),
        );
        answer = await send();
      }
      // These say nothing about rights: stop instead of writing them down as an answer.
      if (
        answer.status === 429 ||
        answer.status === 401 ||
        answer.status >= 500
      ) {
        throw new Error(
          `${fn.id} answered ${answer.status}. Nothing was recorded.`,
        );
      }
      return {
        status: answer.status,
        body: await answer.json().catch(() => null),
      };
    },
    skip: {
      listNoteSections:
        "It names the note in its address; getNoteSection says the same about each section.",
      countVisibleNotes: "A figure on the start page, without a route.",
      getPublicNote: "A page without a sign-in, without a route.",
    },
  };
}
