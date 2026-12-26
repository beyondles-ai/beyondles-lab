/**
 * Who is behind a principal: for messages, for the persons who decide and for "n people"
 * (SPEC-access-core 13.1, 13.6, 18.1, 18.4, 24f).
 *
 * The product's own function comes first and wins where it answers: only the product knows its own
 * groups. For teams, the company and the places of the platform, the platform answers. Its lists
 * hold only persons who may use the calling product.
 *
 * All of this asks the network. Never call it inside a transaction.
 */
import { P, parsePrincipal } from "./principals";
import type { AccessPlatformClient, AccessRegistry, Log, MembersOf, PrincipalMembers } from "./types";

export interface MembersSource {
  registry: AccessRegistry;
  platform?: Pick<AccessPlatformClient, "principalMembers"> | null;
  membersOf?: MembersOf;
}
/** `null` = nobody knows. An outage is thrown and never looks like an answer. */
export type MembersReader = (principal: string) => Promise<PrincipalMembers | null>;

/** The principal to ask the platform about, or `null` for one it cannot answer. */
function askedAs(registry: AccessRegistry, organisationId: string, principal: string): string | null {
  const parsed = parsePrincipal(principal);
  if (parsed === null || (parsed.organisationId !== null && parsed.organisationId !== organisationId)) return null;
  if (parsed.kind === "team" || parsed.kind === "org") return principal;
  if (parsed.kind !== "platform_group") return null;
  if (parsed.group !== "product-admins") return principal;
  // A core product has no admins of its own: they are those of the organisation (24f.3).
  if (parsed.productKey === "core" && registry.core) return P.orgAdmins(organisationId);
  return parsed.productKey === registry.productKey ? principal : null;
}

/** Make one per piece of work: it asks about a principal once and remembers the answer. */
export function membersReader(source: MembersSource, organisationId: string): MembersReader {
  const answers = new Map<string, Promise<PrincipalMembers | null>>();
  const read = async (principal: string): Promise<PrincipalMembers | null> => {
    if (parsePrincipal(principal) === null) return null;
    const own = (await source.membersOf?.(organisationId, principal)) ?? null;
    if (own !== null) return { userIds: own, truncated: false };
    const asked = askedAs(source.registry, organisationId, principal);
    if (asked === null || !source.platform) return null;
    if (asked !== principal) return reader(asked);
    // Not known there, for example an archived team: nobody carries it.
    return (await source.platform.principalMembers(organisationId, asked)) ?? { userIds: [], truncated: false };
  };
  const reader: MembersReader = (principal) => {
    const known = answers.get(principal);
    if (known !== undefined) return known;
    const answer = read(principal);
    answers.set(principal, answer);
    return answer;
  };
  return reader;
}

export interface PeopleCount {
  people: number;
  /** The platform cut a list: there are persons nobody named. `people` is surely reached. */
  morePeople?: true;
}

const GROUPS: readonly string[] = ["team", "org", "platform_group", "lab_group"];

/**
 * How many persons these principals are, without `except`. Whoever is in several counts once. A
 * group nobody can open counts as nobody. When a list was cut, the number is everybody who is
 * known: that many are surely reached.
 */
export async function countPeople(read: MembersReader, principals: Iterable<string>, except?: string): Promise<PeopleCount> {
  const people = new Set<string>();
  const groups: string[] = [];
  for (const principal of new Set(principals)) {
    const parsed = parsePrincipal(principal);
    if (parsed?.kind === "user" && parsed.id !== null) people.add(parsed.id);
    else if (parsed !== null && GROUPS.includes(parsed.kind)) groups.push(principal);
  }
  let cut = false;
  let floor = 0;
  await each(groups, async (group) => {
    const members = await read(group);
    for (const userId of members?.userIds ?? []) people.add(userId);
    if (members?.truncated !== true) return;
    cut = true;
    floor = Math.max(floor, members.userIds.length);
  });
  if (except !== undefined) people.delete(except);
  // A cut list has at least one person more than it names, so without `except` it still has that many.
  // What is shown is "at least" this number (24j.6).
  return cut ? { people: Math.max(floor, people.size), morePeople: true } : { people: people.size };
}

/** One line for the product's log, without an id: only the kind of the principal and the number. */
export function logCutList(log: Log, principal: string, members: PrincipalMembers, what: string): void {
  if (!members.truncated) return;
  log({
    level: "warn",
    code: "ACCESS_MEMBERS_TRUNCATED",
    message: `A list of members is longer than the platform tells. ${what}`,
    detail: { kind: parsePrincipal(principal)?.kind ?? "unknown", listed: members.userIds.length },
  });
}

const AT_ONCE = 8;

/** Runs `work` for every item, a few at a time. The first failure is the failure of all. */
export async function each<T, R>(items: readonly T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const at = next;
      next += 1;
      results[at] = await work(items[at] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, items.length) }, worker));
  return results;
}
