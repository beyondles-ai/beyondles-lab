/**
 * Block 24 of the frame check: migration folders.
 *
 * Prisma applies `prisma/migrations/<folder>` in the order of the folder
 * names. Two folders with the same leading number (two branches that both
 * created "the next" migration) apply in an order nobody chose, and a name
 * outside `<number>_<lower_case_words>` sorts somewhere unexpected. Every
 * folder matches ^\d+_[a-z0-9_]+$ and its leading number is unique.
 */
export const MIGRATION_FOLDER = /^\d+_[a-z0-9_]+$/;

export function migrationFindings(ctx) {
  const folders = [
    ...new Set(
      ctx
        .under("prisma/migrations")
        .map((rel) => rel.split("/"))
        .filter((parts) => parts.length >= 4)
        .map((parts) => parts[2]),
    ),
  ].sort();
  const out = [];
  const byNumber = new Map();
  for (const name of folders) {
    if (!MIGRATION_FOLDER.test(name)) {
      out.push(
        `prisma/migrations/${name}: the folder name must be <number>_<lower_case_words> (e.g. 0004_add_reports)`,
      );
      continue;
    }
    const number = name.split("_")[0];
    byNumber.set(number, [...(byNumber.get(number) ?? []), name]);
  }
  for (const [number, names] of byNumber)
    if (names.length > 1)
      out.push(
        `prisma/migrations: ${names.join(" and ")} share the number ${number}; give the newer one the next free number. Not yet applied anywhere: rename the folder. Already applied: renaming alone makes Prisma run it again, so rename the folder and its row in _prisma_migrations together on every database (one release, with Beyondles), never the folder alone`,
      );
  return out;
}
