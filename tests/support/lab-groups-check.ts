/**
 * Groups only this Lab knows (Dev #453, N2 and N26). The search of the share
 * dialog gives names and never a right, so a Lab that offers its groups there
 * hands in the guard too, and what the dialog and the messages need to name a
 * group and to reach its members.
 *
 * Every value is read as unknown, so the file also fits a Lab whose
 * `lab-principals.ts` is from before these hooks.
 */
interface Names {
  readonly groupsWithoutPerson?: readonly string[];
}

const WITH_A_SEARCH = {
  checkLabGroups:
    "that is the guard when a list is saved, and without it no group can be saved",
  labGroupLabels: "the dialog would show the group without its name",
  membersOf:
    "nobody would know who is in the group: no message, no number of people, and every job that asks hears unknown",
} as const;

export function labGroupProblems(
  /** Everything `src/lib/access/lab-principals.ts` exports. */
  own: Readonly<Record<string, unknown>>,
  /** The registry, and `CALLER_OPTIONS` of `src/lib/platform/access.ts`. */
  { registry, options }: { registry: Names; options: Names },
): string[] {
  const problems =
    own.labGroups === undefined
      ? []
      : Object.entries(WITH_A_SEARCH)
          .filter(([name]) => typeof own[name] !== "function")
          .map(
            ([name, why]) =>
              `lab-principals.ts offers groups in the search (labGroups) without ${name}: ${why}`,
          );
  const names = (one: Names) =>
    JSON.stringify([...(one.groupsWithoutPerson ?? [])].sort());
  if (names(registry) !== names(options))
    problems.push(
      `groupsWithoutPerson is ${names(registry)} in the registry and ${names(options)} in CALLER_OPTIONS: take the one constant in both, or machines carry a group the registry does not guard`,
    );
  return problems;
}
