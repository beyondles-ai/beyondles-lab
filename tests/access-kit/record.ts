/**
 * Step 1 of 19.2: what every reading route says today, to six people and to every machine the
 * product lets in. Kept are the status, the ids and a count. Never a title, never a body.
 */
import { askedAbout, type LeakFunction, type Manifest, type ThingRef } from "./rule";

export const RECORD_ROLES = [
  "owner",
  "team member",
  "team manager",
  "outsider",
  "organisation admin",
  "other organisation",
] as const;
export type RecordRole = (typeof RECORD_ROLES)[number];

export interface RecordWorld {
  /** One real person per role, as the product signs people in. `null` = this company has nobody like that; it is written down. */
  people: Record<RecordRole, unknown>;
  /** The machines the product lets in, by a name that stays the same. */
  machines: Record<string, unknown>;
  /** The ids to ask for, by type. */
  things(organisationId: string): Promise<Record<string, readonly string[]>>;
  call(fn: LeakFunction, asker: unknown, params: Record<string, string>): Promise<{ status: number; body: unknown }>;
  params(fn: LeakFunction, ref: ThingRef): Record<string, string>;
  /** Pages, addresses of public things and the like, by function: skipped with a reason. */
  skip?: Readonly<Record<string, string>>;
}

export interface RecordedCall {
  fn: string;
  who: string;
  type: string | null;
  id: string | null;
  status: number;
  /** The known ids the answer names, sorted. */
  ids: string[];
  count: number | null;
}
export interface Recorded {
  product: string;
  organisationId: string;
  takenAt: string;
  missing: string[];
  calls: RecordedCall[];
}

export async function recordAnswers(input: {
  product: string;
  organisationId: string;
  manifest: Manifest;
  world: RecordWorld;
}): Promise<Recorded> {
  const { product, organisationId, manifest, world } = input;
  const things = await world.things(organisationId);
  const known = Object.values(things).flat();
  const askers: Array<[string, unknown]> = [
    ...RECORD_ROLES.map((role): [string, unknown] => [role, world.people[role] ?? null]),
    ...Object.entries(world.machines),
  ];
  const missing = askers.filter(([, asker]) => asker === null).map(([name]) => name);
  const calls: RecordedCall[] = [];
  for (const [id, entry] of Object.entries(manifest)) {
    const fn: LeakFunction = { ...entry, id };
    const { access } = entry;
    if (access === undefined) throw new Error(`access-kit: ${id} has no \`access\`, so it cannot be recorded.`);
    if (world.skip?.[id] !== undefined || !reads(entry)) continue;
    const about = askedAbout(access);
    const refs: Array<[string | null, string | null]> =
      about !== null ? (things[about.type] ?? []).map((one) => [about.type, one]) : [["type" in access ? access.type : null, null]];
    for (const [who, asker] of askers) {
      if (asker === null) continue;
      for (const [type, one] of refs) {
        const answer = await world.call(fn, asker, world.params(fn, { type: type ?? "", id: one ?? "", organisationId }));
        const text = typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body ?? null);
        calls.push({
          fn: id,
          who,
          type,
          id: one,
          status: answer.status,
          ids: known.filter((candidate) => text.includes(candidate)).sort(),
          count: countOf(answer.body),
        });
      }
    }
  }
  return { product, organisationId, takenAt: new Date().toISOString(), missing, calls };
}

/** Every read, list, search, count and export route, and nothing that changes something. */
function reads(entry: Manifest[string]): boolean {
  const { access } = entry;
  if (access === undefined || (entry.effects ?? []).length > 0 || entry.humanOnly === true) return false;
  const method = (entry.rest as { method?: string } | undefined)?.method;
  if (access.kind === "list") return method === undefined || method === "GET" || method === "POST";
  return (access.kind === "thing" || access.kind === "person" || access.kind === "role") && method === "GET";
}

function countOf(body: unknown, depth = 0): number | null {
  if (typeof body !== "object" || body === null || Array.isArray(body) || depth > 3) return null;
  for (const [key, value] of Object.entries(body)) {
    if (typeof value === "number" && ["count", "total", "totalcount", "total_count"].includes(key.toLowerCase())) return value;
    const inside = countOf(value, depth + 1);
    if (inside !== null) return inside;
  }
  return null;
}
