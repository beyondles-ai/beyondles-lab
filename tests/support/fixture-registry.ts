import type {
  AccessRegistry,
  AccessRegistryInput,
  OffboardingFacts,
  SqlExecutor,
  ThingType,
} from "@/lib/platform-client/core/access-list";

/**
 * Types a Lab may have and the template has not (Dev #453, N27 and N37), for the
 * tests of the wiring:
 *
 *  - `course`: its table also holds rows of a catalogue that belong to no
 *    organisation, and its title stands in another table (`titlesOf`).
 *  - `kept_course`: the same, and the law keeps it. It has a trash.
 *  - `kept_document`: the law keeps it, and it has no trash at all.
 *
 * The tables are made and dropped by the test that needs rows.
 */
export const FIXTURE_TABLES = {
  course: "fixture_courses",
  kept_course: "fixture_kept_courses",
  kept_document: "fixture_kept_documents",
} as const;
export type FixtureType = keyof typeof FIXTURE_TABLES;

const NAMES = "fixture_course_names";

/** What the package asked `titlesOf`, call by call, and how a test makes it fail. */
export const titles = { asked: [] as string[][], fails: null as string | null };

async function namesOf(
  tx: SqlExecutor,
  ids: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  titles.asked.push([...ids]);
  if (titles.fails !== null) throw new Error(titles.fails);
  const rows = await tx.query<{ id: string; title: string }>(
    `SELECT course_id AS id, title FROM ${NAMES} WHERE course_id = ANY($1::text[])`,
    [[...ids]],
  );
  return new Map(rows.map(({ id, title }) => [id, title]));
}

async function plainFacts(
  _tx: SqlExecutor,
  ids: readonly string[],
): Promise<ReadonlyMap<string, OffboardingFacts>> {
  return new Map(
    ids.map((id) => [id, { holdsOutsiderData: false, hasScheduled: false }]),
  );
}

const shared = {
  columns: "camel",
  allowed: { user: "change", team: "change", org: "change" },
  offboardingFacts: plainFacts,
} satisfies Partial<ThingType>;

export const FIXTURE_TYPES = {
  course: {
    ...shared,
    table: FIXTURE_TABLES.course,
    titleColumn: null,
    titlesOf: namesOf,
    usable: true,
    link: (id) => `/courses/${id}`,
    labels: { en: "Course", de: "Kurs" },
    retention: "deletable",
  },
  kept_course: {
    ...shared,
    table: FIXTURE_TABLES.kept_course,
    titleColumn: null,
    titlesOf: namesOf,
    usable: true,
    link: (id) => `/kept-courses/${id}`,
    labels: { en: "Course with proofs", de: "Kurs mit Nachweisen" },
    retention: "keep",
  },
  kept_document: {
    ...shared,
    table: FIXTURE_TABLES.kept_document,
    titleColumn: "title",
    usable: false,
    link: (id) => `/documents/${id}`,
    labels: { en: "Signed document", de: "Unterschriebenes Dokument" },
    retention: "keep",
    trashable: false,
  },
} satisfies Record<FixtureType, ThingType>;

/** The registry of the template with the three types beside its own. */
export const withFixtureTypes = (
  real: AccessRegistry,
): AccessRegistryInput => ({
  productKey: real.productKey,
  adminLikeGroups: real.adminLikeGroups,
  groupsWithoutPerson: real.groupsWithoutPerson,
  types: {
    note: real.types.note!,
    note_section: real.types.note_section!,
    ...FIXTURE_TYPES,
  },
  companyKeys: real.companyKeys,
});

/**
 * The two rules of a table that holds rows of a catalogue beside listed rows. A
 * Lab puts them into the migration that makes the organisation optional.
 *
 *  1. A row without an organisation has no owner, no place and no list.
 *  2. A row never changes between the two sides. The first rule alone does not
 *     see a course of one customer whose owner and list are emptied in the same
 *     statement: every customer would read it from then on.
 */
export const catalogueRules = (table: string): string => `
  ALTER TABLE "${table}" ADD CONSTRAINT "${table}_catalogue_has_no_list" CHECK (
    "organisationId" IS NOT NULL
    OR ("ownerUserId" IS NULL AND "managedBy" IS NULL AND "accessKeys" IS NOT DISTINCT FROM '{}'::text[]));
  CREATE FUNCTION "${table}_keep_side"() RETURNS trigger AS $$
  BEGIN
    RAISE EXCEPTION '${table}: a row does not change between an organisation and the catalogue'
      USING ERRCODE = 'check_violation';
  END;
  $$ LANGUAGE plpgsql;
  CREATE TRIGGER "${table}_keep_side" BEFORE UPDATE ON "${table}"
    FOR EACH ROW WHEN ((OLD."organisationId" IS NULL) <> (NEW."organisationId" IS NULL))
    EXECUTE FUNCTION "${table}_keep_side"();`;

export const dropFixtureTables = (): string =>
  [
    ...Object.values(FIXTURE_TABLES).map(
      (table) => `DROP TABLE IF EXISTS "${table}";`,
    ),
    `DROP TABLE IF EXISTS ${NAMES};`,
    `DROP FUNCTION IF EXISTS "${FIXTURE_TABLES.course}_keep_side"();`,
  ].join("\n");

/** With the access fields of `notes`, as the migration of a Lab adds them. Only `course` has a catalogue. */
export const createFixtureTables = (): string => `
  ${Object.values(FIXTURE_TABLES)
    .map(
      (table) => `
  CREATE TABLE "${table}" (LIKE notes INCLUDING DEFAULTS INCLUDING CONSTRAINTS);
  ALTER TABLE "${table}" ADD PRIMARY KEY (id), ALTER title DROP NOT NULL,
    ADD CONSTRAINT "${table}_organisation" FOREIGN KEY ("organisationId") REFERENCES organisations (id) ON DELETE CASCADE;`,
    )
    .join("")}
  ALTER TABLE "${FIXTURE_TABLES.course}" ALTER "organisationId" DROP NOT NULL;
  ${catalogueRules(FIXTURE_TABLES.course)}
  CREATE TABLE ${NAMES} (course_id text PRIMARY KEY, title text NOT NULL);`;

/** Where the title of a course stands. */
export const nameCourse = `INSERT INTO ${NAMES} (course_id, title) VALUES ($1, $2)`;
