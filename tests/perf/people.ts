import { randomUUID } from "node:crypto";

import type { Actor } from "@/lib/actor";
import type { Caller } from "@/lib/platform-client/core/access-list";

import { SEED_PEOPLE, SEED_TEAM } from "../access-kit/seed";
import { actorOf } from "../db/actors";

/** The askers of the measurements, built by the same functions the doors use. */
export const PERF_ORG = "5eed0000-0000-4000-8000-000000000453";

/** The teams of the kit's seed: every tenth note belongs to one of 400. */
export const seedTeam = (n: number) =>
  `5eed0002-0000-4000-8000-${String(n).padStart(12, "0")}`;
const teams = (count: number) =>
  Array.from({ length: count }, (_, n) => seedTeam(n + 2));

export interface Asker {
  name: string;
  actor: Actor;
  caller: Caller;
}

async function asker(
  name: string,
  userId: string,
  inTeams: string[] = [],
): Promise<Asker> {
  const actor = await actorOf(PERF_ORG, { userId, teams: inTeams });
  return { name, actor, caller: actor.caller };
}

export async function askers(): Promise<
  Record<"few" | "many" | "usual" | "extreme" | "member", Asker>
> {
  return {
    few: await asker("sees 20", SEED_PEOPLE.few),
    many: await asker("sees almost all", SEED_PEOPLE.many),
    // Himself, his company and 28 teams.
    usual: await asker("usual person, 30 principals", randomUUID(), teams(28)),
    extreme: await asker(
      "extreme person, 200 principals",
      SEED_PEOPLE.groups,
      teams(198),
    ),
    member: await asker("member of a team of 500", randomUUID(), [SEED_TEAM]),
  };
}
