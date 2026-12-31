/**
 * The data of the load test (SPEC-access-core 22.3) and the numbers of the lists on it. Only in a
 * database with `_h1` in its name.
 */
import {
  assertTestDatabase,
  quoted,
  typeOf,
  type AccessRegistry,
  type AccessRule,
  type AccessThing,
  type Caller,
  type EntryInput,
  type RegisteredType,
  type RunInTransaction,
  type SqlExecutor,
} from "./rule";

export interface SeedOptions {
  /** The type of the 100,000 things. */
  type: string;
  /** The type of the 100,000 contained things. Its parent has to be `type`. */
  contained?: string;
  /** The columns of the product beside the access columns, for row number `n`. */
  row(type: string, n: number): Record<string, unknown>;
  /** Default 100,000. Less for a quick look; the numbers of the contract are for the default. */
  things?: number;
  /** Rows per statement. Default 5,000. */
  batch?: number;
  /** Repetitions per number. Default 20. */
  repeat?: number;
  /** Tries `accessIds` with these caps. Default 500, 2,000 and 5,000. */
  caps?: readonly number[];
  /** A pool for "50 persons at once". Without it that number is left out. */
  pool?: RunInTransaction;
  /** Things made from several of the things above (5.4). The product writes and lists them itself. */
  derived?: SeedDerived;
}

/** One thing made from others: write it with exactly these sources. The id is a uuid and the same in every run. */
export interface SeedDerivedRow {
  id: string;
  n: number;
  organisationId: string;
  sources: readonly string[];
}

export interface SeedDerived {
  /** The name the manifest gives them. */
  name: string;
  /** Sources of each one. The contract measures 3. */
  each: number;
  /** Writes these rows and their sources. A row that is there already stays (`ON CONFLICT DO NOTHING`). */
  insert(tx: SqlExecutor, rows: readonly SeedDerivedRow[]): Promise<void>;
  /** The product's own list for this caller, its first page as the product asks for it. Answers the rows. */
  list(tx: SqlExecutor, caller: Caller): Promise<readonly unknown[]>;
  /** The tables `insert` writes to, for fresh statistics. */
  tables?: readonly string[];
}

const number = (head: string, n: number) => `${head}${String(n).padStart(12, "0")}`;
export const SEED_PEOPLE = {
  /** Owns almost everything. */
  many: "5eed0001-0000-4000-8000-000000000001",
  /** Is named on 20 things. */
  few: "5eed0001-0000-4000-8000-000000000002",
  /** A usual person: 30 principals, which are himself, his company and 28 teams. The budgets are his. */
  usual: "5eed0001-0000-4000-8000-000000000004",
  /** Carries 200 principals. */
  groups: "5eed0001-0000-4000-8000-000000000003",
} as const;
/** A team with 500 members: what a list costs does not depend on how many they are. */
export const SEED_TEAM = "5eed0002-0000-4000-8000-000000000001";
const SEES = 20;
const ENTRIES = 5_000;
/** How many things made from others: as many as things, at most these. */
const DERIVED = 20_000;
const TEAMS = 400;

const HEADS = { thing: "5eed0003-0000-4000-8000-", contained: "5eed0004-0000-4000-8000-", derived: "5eed0006-0000-4000-8000-" } as const;
export const seedId = (kind: keyof typeof HEADS, n: number) => number(HEADS[kind], n);
const person = (n: number) => number("5eed0005-0000-4000-8000-", n);
const team = (n: number) => number("5eed0002-0000-4000-8000-", n);

export interface Seeded {
  database: string;
  things: number;
  contained: number;
  /** Only with the option `derived`. */
  derived?: number;
}

/** Why the load test cannot take these types, or `null`. Asked before anything is written. */
export function seedProblem(registry: AccessRegistry, options: Pick<SeedOptions, "type" | "contained" | "derived" | "things">): string | null {
  const made = options.derived;
  if (made !== undefined) {
    const total = options.things ?? 100_000;
    if (!Number.isSafeInteger(made.each) || made.each < 1 || made.each > total) {
      return `access-kit: derived.each is a whole number from 1 to the number of things (${total}).`;
    }
    if (Object.prototype.hasOwnProperty.call(registry.types, made.name) && typeOf(registry, made.name).sources === undefined) {
      return `access-kit: derived names "${made.name}", but "${made.name}" has a list of its own and is not made from others.`;
    }
  }
  const derived = [options.type, options.contained].find((type) => type !== undefined && typeOf(registry, type).sources !== undefined);
  return derived === undefined
    ? null
    : `access-kit: the load test cannot fill "${derived}", which is made from sources: it knows no level on the sources. ` +
        "Measure the lists of this type in the product.";
}

function assertSeedable(registry: AccessRegistry, options: SeedOptions): void {
  const problem = seedProblem(registry, options);
  if (problem !== null) throw new Error(problem);
}

export async function seed(
  run: RunInTransaction,
  rule: AccessRule,
  registry: AccessRegistry,
  organisationId: string,
  options: SeedOptions,
): Promise<Seeded> {
  assertSeedable(registry, options);
  const database = await run((tx) => assertTestDatabase(tx));
  const total = options.things ?? 100_000;
  const size = options.batch ?? 5_000;
  const top = typeOf(registry, options.type);
  const inside = options.contained === undefined ? null : typeOf(registry, options.contained);
  if (inside !== null && inside.parent?.type !== options.type) {
    throw new Error(`access-kit: ${options.contained} does not lie in ${options.type}.`);
  }

  const every = Math.max(1, Math.floor(total / SEES));
  /** Whom a thing is shared with. Thing 1 has 5,000 entries. */
  const listOf = (n: number): EntryInput[] => {
    const entries: EntryInput[] = [];
    if (n === 1) for (let one = 1; one <= ENTRIES; one += 1) entries.push({ principal: `user:${person(one)}`, level: "see" });
    if (n % every === 0) entries.push({ principal: `user:${SEED_PEOPLE.few}`, level: "use" });
    if (n % 10 === 0) entries.push({ principal: `team:${team((n / 10) % TEAMS)}`, level: "change" });
    if (n % 1_000 === 0) entries.push({ principal: `team:${SEED_TEAM}`, level: "see" });
    return entries;
  };

  for (let from = 1; from <= total; from += size) {
    const numbers = Array.from({ length: Math.min(size, total - from + 1) }, (_, index) => from + index);
    await run(async (tx) => {
      const insert = async (declared: RegisteredType, rows: Array<Record<string, unknown>>) => {
        const names = Object.keys(rows[0] as object).map(quoted).join(", ");
        const table = quoted(declared.table);
        await tx.query(
          `INSERT INTO ${table} (${names}) SELECT ${names} FROM jsonb_populate_recordset(NULL::${table}, $1::jsonb)
           ON CONFLICT DO NOTHING`,
          [JSON.stringify(rows)],
        );
      };
      const at = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 60_000).toISOString();
      const access = (declared: RegisteredType, id: string, n: number, inherits: boolean, keys: string[]) => {
        const { columns } = declared;
        return {
          [columns.id]: id,
          ...(columns.organisationId === null ? {} : { [columns.organisationId]: organisationId }),
          [columns.ownerUserId]: inherits ? null : ownerOf(n),
          [columns.inherits]: inherits,
          [columns.accessVersion]: 1,
          [columns.privateHistory]: "known",
          [columns.createdAt]: at(n),
          [columns.accessKeys]: keys,
        };
      };
      await insert(
        top,
        numbers.map((n) => ({
          ...options.row(options.type, n),
          ...access(top, seedId("thing", n), n, false, rule.accessKeysOf({ ownerUserId: ownerOf(n), managedBy: null, entries: listOf(n).map(asEntry) })),
        })),
      );
      if (inside !== null && options.contained !== undefined) {
        const { contained } = options;
        await insert(
          inside,
          numbers.map((n) => ({
            ...options.row(contained, n),
            ...access(inside, seedId("contained", n), n, true, []),
            [inside.parent?.column as string]: seedId("thing", n),
          })),
        );
      }
      const entries = numbers.flatMap((n) => listOf(n).map((entry) => ({ id: seedId("thing", n), ...entry })));
      if (entries.length > 0) {
        await tx.query(
          `INSERT INTO access_entries (organisation_id, object_type, object_id, principal, level)
           SELECT $1, $2, e.id, e.principal, e.level FROM jsonb_to_recordset($3::jsonb) AS e(id text, principal text, level text)
           ON CONFLICT DO NOTHING`,
          [organisationId, options.type, JSON.stringify(entries)],
        );
      }
    });
  }
  // Fresh statistics: without them Postgres plans for an empty table.
  await run(async (tx) => {
    for (const declared of [top, inside]) if (declared !== null) await tx.query(`ANALYZE ${quoted(declared.table)}`, []);
    await tx.query("ANALYZE access_entries", []);
  });
  const filled = { database, things: total, contained: inside === null ? 0 : total };
  return options.derived === undefined ? filled : { ...filled, derived: await fillDerived(run, organisationId, options.derived, total, size) };
}

/**
 * What the things made from others stand on. Every other one stands on things of one team, so its
 * members see it; the rest on things from everywhere, which hardly anybody sees all of. A list then
 * has both to find and to leave out.
 */
function sourcesOf(n: number, each: number, total: number): string[] {
  const chosen = new Set<number>();
  for (let index = 0; index < each; index += 1) {
    // Things a multiple of 10 * TEAMS apart are shared with the same team.
    let one = n % 2 === 0 ? ((10 * (n / 2) + 10 * TEAMS * index - 1) % total) + 1 : ((n * 7 + index * 7_919) % total) + 1;
    while (chosen.has(one)) one = (one % total) + 1;
    chosen.add(one);
  }
  return [...chosen].map((one) => seedId("thing", one));
}

async function fillDerived(run: RunInTransaction, organisationId: string, derived: SeedDerived, total: number, size: number): Promise<number> {
  const count = Math.min(DERIVED, total);
  for (let from = 1; from <= count; from += size) {
    const rows = Array.from({ length: Math.min(size, count - from + 1) }, (_, index): SeedDerivedRow => {
      const n = from + index;
      return { id: seedId("derived", n), n, organisationId, sources: sourcesOf(n, derived.each, total) };
    });
    await run((tx) => derived.insert(tx, rows));
  }
  await run(async (tx) => {
    for (const table of derived.tables ?? []) await tx.query(`ANALYZE ${quoted(table)}`, []);
  });
  return count;
}

/** One in fifty belongs to somebody else, so `many` sees almost all and not all. */
const ownerOf = (n: number) => (n % 50 === 0 ? person(1 + (n % 400)) : SEED_PEOPLE.many);
const asEntry = (entry: EntryInput) => ({ ...entry, grantedBy: null, grantedAt: new Date(0), origin: "person" as const });

/* ----------------------------------------------------------------------------- measure */

export interface Measured {
  name: string;
  /** Milliseconds. */
  mean: number;
  p95: number;
  errors: number;
  /** Which index the query went through, or what the short list answered. */
  plan?: string;
}

function caller(organisationId: string, userId: string, more: readonly string[] = []): Caller {
  return {
    organisationId,
    principals: [`user:${userId}`, `org:${organisationId}`, ...more].sort(),
    callerKind: "human",
    personUserId: userId,
    scopes: null,
    humanPresent: true,
    capabilityId: null,
    viaRef: null,
    keyId: null,
    reach: null,
    capabilityOwnerUserId: null,
    context: null,
  } as Caller;
}

/**
 * The other way of 9.5: only the principals that stand in an entry of the organisation at all. The
 * person and his groups stay, because an owner and a place have no entry. A list with it has to
 * look first, every time: a principal may get its first entry at any moment.
 */
export async function shortenedCaller(
  tx: SqlExecutor,
  registry: AccessRegistry,
  type: string,
  organisationId: string,
  asked: Caller,
): Promise<Caller> {
  const types = [type, typeOf(registry, type).parent?.type].filter((name): name is string => name !== undefined);
  const known = await tx.query<{ name: string }>(
    `SELECT p.name FROM unnest($2::text[]) AS p(name)
      WHERE p.name LIKE 'user:%' OR p.name LIKE 'group:%' OR EXISTS (
        SELECT 1 FROM access_entries AS e
         WHERE e.organisation_id = $1 AND e.principal = p.name AND e.object_type = ANY($3::text[]))`,
    [organisationId, [...asked.principals], types],
  );
  return { ...asked, principals: known.map((row) => row.name).sort() };
}

export async function measure(
  run: RunInTransaction,
  rule: AccessRule,
  registry: AccessRegistry,
  organisationId: string,
  options: SeedOptions,
): Promise<Measured[]> {
  assertSeedable(registry, options);
  await run((tx) => assertTestDatabase(tx));
  const repeat = options.repeat ?? 20;
  const lines: Measured[] = [];
  const timed = async (name: string, work: () => Promise<unknown>, plan?: string, times = repeat): Promise<void> => {
    const took: number[] = [];
    let errors = 0;
    await work().catch(() => undefined); // warm
    for (let turn = 0; turn < times; turn += 1) {
      const start = performance.now();
      try {
        await work();
      } catch {
        errors += 1;
      }
      took.push(performance.now() - start);
    }
    lines.push({ name, ...summary(took), errors, ...(plan === undefined ? {} : { plan }) });
  };

  const inTeams = (count: number) => Array.from({ length: count }, (_, n) => `team:${team(n + 2)}`);
  const people: Array<[string, Caller]> = [
    [`sees ${SEES}`, caller(organisationId, SEED_PEOPLE.few)],
    ["sees almost all", caller(organisationId, SEED_PEOPLE.many)],
    ["usual person, 30 principals", caller(organisationId, SEED_PEOPLE.usual, inTeams(28))],
    ["200 principals", caller(organisationId, SEED_PEOPLE.groups, inTeams(198))],
    ["member of the team of 500", caller(organisationId, person(9_000), [`team:${SEED_TEAM}`])],
  ];

  /* ---- the rule itself, on the thing with 5,000 entries */
  const big: AccessThing = await run(async (tx) => {
    const { table, columns } = typeOf(registry, options.type);
    const rows = await tx.query(`SELECT * FROM ${quoted(table)} WHERE ${quoted(columns.id)}::text = $1`, [seedId("thing", 1)]);
    return rule.thingFromRow(registry, options.type, rows[0] as Record<string, unknown>, organisationId);
  });
  const small: AccessThing = { ...big, accessKeys: big.accessKeys.slice(0, 20) };
  for (const [name, thing] of [["20 entries", small], ["5,000 entries", big]] as const) {
    const asked = people[1]?.[1] as Caller;
    const took: number[] = [];
    for (let turn = 0; turn < 2_000; turn += 1) {
      const start = performance.now();
      rule.levelOf(thing, organisationId, asked);
      took.push(performance.now() - start);
    }
    lines.push({ name: `levelOf, ${name}`, ...summary(took), errors: 0 });
  }

  /* ---- lists and counts */
  const types = [options.type, ...(options.contained === undefined ? [] : [options.contained])];
  for (const type of types) {
    const declared = typeOf(registry, type);
    for (const [who, asked] of people) {
      const page = listQuery(rule, registry, declared, organisationId, asked, null);
      const count = { text: page.count, params: page.params };
      const query = (text: string, params: readonly unknown[]) => () => run((tx) => tx.query(text, params));
      const plan = (text: string, params: readonly unknown[]) => run(async (tx) => shortPlan(await tx.query(`EXPLAIN (FORMAT JSON) ${text}`, params)));
      await timed(`${type}, ${who}: list of 50, plain filter`, query(page.list, page.params), await plan(page.list, page.params));
      await timed(`${type}, ${who}: count, plain filter`, query(count.text, count.params), await plan(count.text, count.params));

      const shortened = await run((tx) => shortenedCaller(tx, registry, type, organisationId, asked));
      const shorter = listQuery(rule, registry, declared, organisationId, shortened, null);
      const left = `${shortened.principals.length} of ${asked.principals.length} principals`;
      for (const [what, text] of [["list of 50", shorter.list], ["count", shorter.count]] as const) {
        await timed(
          `${type}, ${who}: ${what}, shortened keys`,
          () =>
            run(async (tx) => {
              const now = await shortenedCaller(tx, registry, type, organisationId, asked);
              const made = listQuery(rule, registry, declared, organisationId, now, null);
              return tx.query(what === "count" ? made.count : made.list, made.params);
            }),
          `${left}; ${await plan(text, shorter.params)}`,
        );
      }

      for (const cap of options.caps ?? [500, 2_000, 5_000]) {
        // `listPlan` with this cap: the short list first, in a transaction with its two settings.
        const ids = () =>
          run(async (tx) => {
            await tx.query("SET LOCAL enable_seqscan = off", []);
            await tx.query("SET LOCAL enable_indexscan = off", []);
            return rule.accessIds(tx, registry, type, organisationId, asked, "see", { cap });
          });
        const found = await ids();
        const answer = found === null ? "filter" : `ids (${found.length})`;
        await timed(
          `${type}, ${who}: listPlan and list of 50, cap ${cap}`,
          async () => {
            const short = listQuery(rule, registry, declared, organisationId, asked, await ids());
            await run((tx) => tx.query(short.list, short.params));
          },
          answer,
        );
      }
    }
  }

  /* ---- 50 persons at once */
  if (options.pool !== undefined) {
    const { pool } = options;
    const declared = typeOf(registry, options.type);
    const took: number[] = [];
    let errors = 0;
    for (let turn = 0; turn < 4; turn += 1) {
      await Promise.all(
        Array.from({ length: 50 }, async (_, n) => {
          const asked = n % 5 === 0 ? (people[1]?.[1] as Caller) : caller(organisationId, n % 2 === 0 ? SEED_PEOPLE.few : person(n + 1));
          const start = performance.now();
          try {
            const ids = await pool(async (tx) => {
              await tx.query("SET LOCAL enable_seqscan = off", []);
              await tx.query("SET LOCAL enable_indexscan = off", []);
              return rule.accessIds(tx, registry, options.type, organisationId, asked, "see");
            });
            const { list, params } = listQuery(rule, registry, declared, organisationId, asked, ids);
            await pool((tx) => tx.query(list, params));
          } catch {
            errors += 1;
          }
          took.push(performance.now() - start);
        }),
      );
    }
    lines.push({ name: `${options.type}: 50 persons at once, listPlan and list of 50`, ...summary(took), errors });
  }

  /* ---- the product's own list of the things made from others. Budget 250 ms, as for every list. */
  if (options.derived !== undefined) {
    const { derived } = options;
    const [who, asked] = people[2] as [string, Caller];
    const list = () => run((tx) => derived.list(tx, asked));
    // How many it found stands beside the time: a list that finds nothing says little.
    const found = await list().then((rows) => `${rows.length} rows`, () => "failed");
    await timed(`${derived.name}, ${who}: the product's list`, list, found);
  }
  return lines;
}

/** The query a list of a product makes: the filter, the newest first, 50 of them. */
function listQuery(
  rule: AccessRule,
  registry: AccessRegistry,
  declared: RegisteredType,
  organisationId: string,
  asked: Caller,
  ids: string[] | null,
): { list: string; count: string; params: unknown[] } {
  const { columns, parent } = declared;
  const above = parent === undefined ? undefined : typeOf(registry, parent.type);
  const filter = rule.sqlAccess(organisationId, asked, "see", {
    alias: "t",
    columns,
    firstParam: 1,
    ...(parent === undefined || above === undefined
      ? {}
      : { parent: { alias: "p", columns: above.columns, required: parent.required } }),
  });
  const join =
    parent === undefined || above === undefined
      ? ""
      : ` LEFT JOIN ${quoted(above.table)} AS "p" ON "p".${quoted(above.columns.id)} = "t".${quoted(parent.column)}`;
  const id = `"t".${quoted(columns.id)}`;
  const short = ids === null ? "" : ` AND ${id} = ANY($${filter.nextParam}::text[]${declared.idType === "uuid" ? "::uuid[]" : ""})`;
  const from = `FROM ${quoted(declared.table)} AS "t"${join} WHERE ${filter.text}${short}`;
  return {
    list: `SELECT ${id} AS "id" ${from} ORDER BY "t".${quoted(columns.createdAt)} DESC LIMIT 50`,
    count: `SELECT count(*) AS "n" ${from}`,
    params: ids === null ? filter.params : [...filter.params, ids],
  };
}

function summary(took: readonly number[]): { mean: number; p95: number } {
  const sorted = [...took].sort((a, b) => a - b);
  return {
    mean: sorted.reduce((sum, one) => sum + one, 0) / Math.max(1, sorted.length),
    p95: sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] ?? 0,
  };
}

/** The scans of a plan in one line. */
function shortPlan(rows: Array<Record<string, unknown>>): string {
  const scans: string[] = [];
  const walk = (node: Record<string, unknown>): void => {
    const type = String(node["Node Type"] ?? "");
    if (type.includes("Scan") && type !== "Bitmap Heap Scan") {
      scans.push([type, node["Index Name"] ?? node["Relation Name"]].filter(Boolean).join(" "));
    }
    for (const child of (node.Plans as Array<Record<string, unknown>> | undefined) ?? []) walk(child);
  };
  const text = Object.values(rows[0] ?? {})[0];
  const parsed = (typeof text === "string" ? JSON.parse(text) : text) as Array<{ Plan: Record<string, unknown> }>;
  if (parsed[0] !== undefined) walk(parsed[0].Plan);
  return [...new Set(scans)].join(" + ");
}
