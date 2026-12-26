/**
 * Names of this Lab's own groups that a machine without a person carries, for
 * example `["reader"]`: every company key, and every run of a team or of the
 * company, always in its own organisation (Dev #453). Lab-owned. The template
 * has none.
 *
 * The one constant for the registry (`registry.ts`) and for the doors
 * (`CALLER_OPTIONS` in `src/lib/platform/access.ts`). Never write the names a
 * second time: the registry is what refuses such a group as a manager.
 *
 * Names, never principals, so nobody can point at another product or
 * organisation. Meant for reading: whatever level a list gives the group, every
 * such key and run has it, and the tenant export, which sees what a company key
 * sees, holds the thing. A name that is also in `ADMIN_LIKE_GROUPS` is refused.
 *
 * It stands in a file of its own, beside `lab-principals.ts`, because that one
 * says who a PERSON is, and is replaced as a whole in tests about people.
 */
export const GROUPS_WITHOUT_PERSON: readonly string[] = [];
