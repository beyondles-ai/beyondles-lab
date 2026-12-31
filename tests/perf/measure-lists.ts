import { accessRegistry } from "@/lib/access/registry";
import * as rule from "@/lib/platform-client/core/access-list";
import type {
  Caller,
  RunInTransaction,
  SqlExecutor,
} from "@/lib/platform-client/core/access-list";
import { countVisibleNotes, listNotes } from "@/server/services/notes";
import { listNoteSections } from "@/server/services/note-sections";

import { seedId, shortenedCaller } from "../access-kit/seed";
import { summary, timed, type Line } from "./bench";
import { PERF_ORG, askers, type Asker } from "./people";

/**
 * Lists and counts of 100,000 notes and 100,000 sections, in every way contract
 * 22.3 names: the plain filter, the short list first with three caps, and the
 * filter with shortened keys. Then the Lab's own functions as they are.
 */
export const CAPS = [500, 2_000, 5_000] as const;
type Type = "note" | "note_section";
type What = "list" | "count";
const TABLE: Record<Type, string> = {
  note: "notes",
  note_section: "note_sections",
};

function query(
  type: Type,
  what: What,
  caller: Caller,
  ids: string[] | null,
): { text: string; params: unknown[] } {
  const { columns, parent } = accessRegistry.types[type]!;
  const filter = rule.sqlAccess(PERF_ORG, caller, "see", {
    alias: "t",
    columns,
    firstParam: 1,
    ...(parent === undefined
      ? {}
      : {
          parent: {
            alias: "p",
            columns: accessRegistry.types[parent.type]!.columns,
            required: parent.required,
          },
        }),
  });
  const join =
    type === "note" ? "" : ` LEFT JOIN notes "p" ON "p".id = "t"."noteId"`;
  const from = `FROM ${TABLE[type]} "t"${join} WHERE ${filter.text}${ids === null ? "" : ` AND "t".id = ANY($${filter.nextParam}::text[])`}`;
  return {
    text:
      what === "count"
        ? `SELECT count(*) AS n ${from}`
        : `SELECT "t".* ${from} ORDER BY "t"."createdAt" DESC LIMIT 50`,
    params: ids === null ? filter.params : [...filter.params, ids],
  };
}

/** The indexes of the plan that really ran. */
async function planOf(
  run: RunInTransaction,
  { text, params }: { text: string; params: unknown[] },
): Promise<string> {
  const rows = await run((sql) =>
    sql.query<Record<string, unknown>>(`EXPLAIN (FORMAT JSON) ${text}`, params),
  );
  const scans = new Set<string>();
  const walk = (node: Record<string, unknown>): void => {
    const kind = String(node["Node Type"]);
    if (/Scan/.test(kind) && kind !== "Bitmap Heap Scan")
      scans.add(
        `${kind} ${String(node["Index Name"] ?? node["Relation Name"] ?? "")}`.trim(),
      );
    for (const child of (node.Plans as Record<string, unknown>[] | undefined) ??
      [])
      walk(child);
  };
  const answer = Object.values(rows[0]!)[0];
  walk((typeof answer === "string" ? JSON.parse(answer) : answer)[0].Plan);
  return [...scans].join(" + ");
}

const shortList = (
  run: RunInTransaction,
  type: Type,
  caller: Caller,
  cap: number,
) =>
  run(async (sql) => {
    // The two settings of `listPlan`; they end with this transaction.
    await sql.query("SET LOCAL enable_seqscan = off", []);
    await sql.query("SET LOCAL enable_indexscan = off", []);
    return rule.accessIds(sql, accessRegistry, type, PERF_ORG, caller, "see", {
      cap,
    });
  });

const budgetOf = (type: Type, what: What): number =>
  what === "count" ? 300 : type === "note" ? 150 : 250;

async function everyWay(
  run: RunInTransaction,
  type: Type,
  what: What,
  { name, caller }: Asker,
): Promise<Line[]> {
  const about = `${type}, ${what === "list" ? "list of 50" : "count"}, ${name}`;
  const budget = budgetOf(type, what);
  const ask = (asked: { text: string; params: unknown[] }) =>
    run((sql) => sql.query(asked.text, asked.params));
  const plain = query(type, what, caller, null);
  const lines = [
    await timed(`${about}: plain filter`, () => ask(plain), {
      budget,
      times: 15,
      note: await planOf(run, plain),
    }),
  ];

  for (const cap of CAPS) {
    const found = await shortList(run, type, caller, cap);
    const note =
      found === null
        ? "more than the cap, then the filter"
        : `${found.length} ids`;
    lines.push(
      await timed(
        `${about}: listPlan, cap ${cap}`,
        async () => {
          const ids = await shortList(run, type, caller, cap);
          // The number of a short list is its length, as in `countVisibleNotes`.
          if (ids === null || what === "list")
            await ask(query(type, what, caller, ids));
        },
        {
          budget,
          note: `${note}; ${await planOf(run, query(type, what, caller, found))}`,
        },
      ),
    );
  }

  // The kit knows a caller by fewer fields than the Lab does; only the principals change.
  const shorten = async (sql: SqlExecutor): Promise<Caller> => ({
    ...caller,
    principals: (
      await shortenedCaller(sql, accessRegistry, type, PERF_ORG, caller)
    ).principals,
  });
  const shorter = await run(shorten);
  lines.push(
    await timed(
      `${about}: shortened keys`,
      () =>
        run(async (sql) => {
          const asked = query(type, what, await shorten(sql), null);
          return sql.query(asked.text, asked.params);
        }),
      {
        budget,
        times: 15,
        note: `${shorter.principals.length} of ${caller.principals.length} principals; ${await planOf(run, query(type, what, shorter, null))}`,
      },
    ),
  );
  return lines;
}

export async function measureLists(run: RunInTransaction): Promise<Line[]> {
  const people = await askers();
  const lines: Line[] = [];

  /* the rule itself */
  const { thing } = (await run((sql) =>
    rule.loadThing(sql, accessRegistry, {
      type: "note",
      id: seedId("thing", 1),
      organisationId: PERF_ORG,
    }),
  ))!;
  const usualThing = { ...thing, accessKeys: thing.accessKeys.slice(0, 20) };
  for (const [name, asked] of [
    ["a thing with 20 entries", usualThing],
    ["extreme thing with 5,000 entries", thing],
  ] as const) {
    for (const who of [people.usual, people.extreme]) {
      const took: number[] = [];
      for (let turn = 0; turn < 5_000; turn += 1) {
        const start = performance.now();
        rule.levelOf(asked, PERF_ORG, who.caller);
        took.push(performance.now() - start);
      }
      lines.push({
        what: `levelOf, ${name}, ${who.name}`,
        ...summary(took),
        errors: 0,
        budget: 0.05,
        note: `${asked.accessKeys.length} keys`,
      });
    }
  }

  for (const type of ["note", "note_section"] as const) {
    for (const what of ["list", "count"] as const) {
      for (const who of Object.values(people))
        lines.push(...(await everyWay(run, type, what, who)));
    }
  }

  /* as the Lab calls it: Prisma, the short list, the views */
  for (const who of Object.values(people)) {
    lines.push(
      await timed(
        `listNotes of this Lab, ${who.name}`,
        () => listNotes(who.actor),
        { budget: 150 },
      ),
    );
    lines.push(
      await timed(
        `countVisibleNotes of this Lab, ${who.name}`,
        () => countVisibleNotes(who.actor),
        { budget: 300 },
      ),
    );
  }
  lines.push(
    await timed(
      `listNoteSections of this Lab, ${people.many.name}`,
      () => listNoteSections(people.many.actor, seedId("thing", 7)),
      { budget: 250 },
    ),
  );
  return lines;
}

/** 50 persons at the same moment, each with the Lab's own list. */
export async function measureCrowd(): Promise<Line[]> {
  const { few, many, usual, member } = await askers();
  const crowd = Array.from({ length: 50 }, (_, n) =>
    n % 5 === 0 ? many : n % 5 === 1 ? few : n % 5 === 2 ? member : usual,
  );
  const took: number[] = [];
  let errors = 0;
  const round = (counts: boolean) =>
    Promise.all(
      crowd.map(async ({ actor }) => {
        const start = performance.now();
        try {
          await listNotes(actor);
          if (counts) took.push(performance.now() - start);
        } catch {
          errors += 1;
        }
      }),
    );
  await round(false);
  for (let turn = 0; turn < 10; turn += 1) await round(true);
  return [
    {
      what: "listNotes of this Lab, 50 persons at once",
      ...summary(took),
      errors,
      budget: 500,
    },
  ];
}
