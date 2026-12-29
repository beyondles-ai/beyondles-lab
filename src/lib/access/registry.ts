import { COMPANY_KEYS } from "@/lib/access/company-keys";
import { memoryHooks } from "@/lib/access/hooks";
import { ADMIN_LIKE_GROUPS } from "@/lib/access/lab-principals";
import { GROUPS_WITHOUT_PERSON } from "@/lib/access/machine-groups";
import { LAB_KEY } from "@/lib/lab";
import {
  defineAccessRegistry,
  type OffboardingFacts,
  type SqlExecutor,
} from "@/lib/platform-client/core/access-list";

/**
 * The things of this Lab that carry an access list (Dev #453). Lab-owned: a
 * Lab replaces the two example types by its own.
 *
 * Every table named here has the access fields of migration 0004, and only the
 * shared package writes them (`writeAccess`, `reconcileAccess`). A mistake in
 * this file throws when the module loads.
 *
 * A Lab WITHOUT ANY LISTED TYPE (only settings, events or counts) keeps this
 * file and writes `types: {}`, `export type AccessType = string;` and an empty
 * `SHARED_BEFORE_THE_LISTS`. Not `keyof` of the empty registry: that is `never`,
 * and no value fits it. The frame files compile over this form, and the Lab
 * shows no trash (tests/unit/no-types.test.ts).
 */

/**
 * Nothing of an outsider and nothing scheduled hangs on a note or a section. Neither word hands a thing
 * over (contract 24z.39): `hasScheduled` is counted for the administrator, and `onHidden` of the type
 * has to end what is planned with the thing and with its parts.
 */
async function plainFacts(
  _tx: SqlExecutor,
  ids: readonly string[],
): Promise<ReadonlyMap<string, OffboardingFacts>> {
  return new Map(
    ids.map((id) => [id, { holdsOutsiderData: false, hasScheduled: false }]),
  );
}

export const accessRegistry = defineAccessRegistry({
  productKey: LAB_KEY,
  adminLikeGroups: ADMIN_LIKE_GROUPS,
  groupsWithoutPerson: GROUPS_WITHOUT_PERSON,
  types: {
    note: {
      table: "notes",
      columns: "camel",
      titleColumn: "title",
      // Summarising a note spends money: that is `use`, not `see`.
      usable: true,
      parts: ["note_section"],
      allowed: {
        user: "change",
        team: "change",
        org: "change",
        cap: "change",
        public: "see",
      },
      link: (id) => `/notes/${encodeURIComponent(id)}`,
      labels: { en: "Note", de: "Notiz" },
      // Notes are kept for a period (src/server/retention/registry.ts), also private ones.
      retention: { expires: true },
      offboardingFacts: plainFacts,
      hooks: memoryHooks,
    },
    /** The example of a thing INSIDE another one: it follows the list of its note until it gets its own. */
    note_section: {
      table: "note_sections",
      columns: "camel",
      titleColumn: "title",
      usable: false,
      parent: {
        type: "note",
        column: "noteId",
        relation: "note",
        required: true,
      },
      allowed: { user: "change", team: "change", org: "change", cap: "change" },
      link: (id) => `/notes/sections/${encodeURIComponent(id)}`,
      labels: { en: "Section", de: "Abschnitt" },
      retention: { expires: true },
      offboardingFacts: plainFacts,
      hooks: memoryHooks,
    },
  },
  // The names stand in src/lib/access/company-keys.ts, once for every reader.
  companyKeys: {
    table: COMPANY_KEYS.table,
    organisationColumn: COMPANY_KEYS.organisationColumn,
    creatorColumn: COMPANY_KEYS.creatorColumn,
    frozenAtColumn: COMPANY_KEYS.frozenAtColumn,
  },
});

/** The names a caller may use for a type of this Lab. */
export type AccessType = "note" | "note_section";

/**
 * SQL on a row: was it shared by the old column, before it ever had a list?
 * Read in one place only, when a person is erased or hands over
 * (`src/lib/access/hand-over.ts`). A type that was never shared any other way
 * than by a list has no line.
 */
export const SHARED_BEFORE_THE_LISTS: Partial<Record<AccessType, string>> = {
  note: `visibility <> 'PRIVATE'`,
};
