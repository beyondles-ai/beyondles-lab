/**
 * Block 24 of the frame check: migration folders.
 *
 * Prisma applies `prisma/migrations/<folder>` in the order of the folder
 * names. Two folders with the same leading number (two branches that both
 * created "the next" migration) apply in an order nobody chose, and a name
 * outside `<number>_<lower_case_words>` sorts somewhere unexpected. Every
 * folder matches ^\d+_[a-z0-9_]+$ and its leading number is unique.
 *
 * The one, closed exception (owner decision of 2026-12-01): duplicates that
 * are already applied on a database stay, because renaming an applied
 * migration makes Prisma run it again. The Lab lists the exact folder names
 * in MIGRATION_BASELINE:
 *
 *   { "appliedDuplicates": ["20261007120000_api_key_scopes", "20261007120000_s10_migration_state"] }
 *
 * A number passes when EVERY folder that carries it is listed. The list may
 * hold only folders that exist and share their number with another folder;
 * a new folder with a listed number still fails. Nothing else can be waived
 * there, and no other block reads the file.
 */
export const MIGRATION_FOLDER = /^\d+_[a-z0-9_]+$/;

/** The closed list of already-applied duplicates (optional; absent = empty). */
export const MIGRATION_BASELINE = "prisma/migration-baseline.json";

/** `{ folders, problems }` of the baseline file. */
export function readMigrationBaseline(ctx) {
  if (!ctx.exists(MIGRATION_BASELINE)) return { folders: [], problems: [] };
  const shape = `${MIGRATION_BASELINE} must be { "appliedDuplicates": ["<folder>", ...] } and nothing else`;
  let data;
  try {
    data = JSON.parse(ctx.read(MIGRATION_BASELINE).replace(/^﻿/, ""));
  } catch {
    return { folders: [], problems: [`${shape}: it is not valid JSON`] };
  }
  const list = data?.appliedDuplicates;
  if (
    !data ||
    typeof data !== "object" ||
    Array.isArray(data) ||
    Object.keys(data).some((k) => k !== "appliedDuplicates") ||
    !Array.isArray(list) ||
    list.some((f) => typeof f !== "string")
  )
    return { folders: [], problems: [shape] };
  const repeated = list.filter((f, i) => list.indexOf(f) !== i);
  return {
    folders: [...new Set(list)],
    problems: repeated.map((f) => `${MIGRATION_BASELINE} lists ${f} twice`),
  };
}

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
  const baseline = readMigrationBaseline(ctx);
  const listed = new Set(baseline.folders);
  const out = [...baseline.problems];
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
  for (const name of baseline.folders) {
    if (!folders.includes(name))
      out.push(
        `${MIGRATION_BASELINE} lists ${name}, which is not a folder in prisma/migrations: the baseline holds only applied folders that exist; remove the line`,
      );
    else if ((byNumber.get(name.split("_")[0]) ?? []).length < 2)
      out.push(
        `${MIGRATION_BASELINE} lists ${name}, which shares its number with no other folder: the baseline holds only already-applied duplicates; remove the line`,
      );
  }
  for (const [number, names] of byNumber) {
    if (names.length < 2) continue;
    const unlisted = names.filter((n) => !listed.has(n));
    if (unlisted.length === 0) continue;
    if (unlisted.length < names.length)
      out.push(
        `prisma/migrations: ${unlisted.join(" and ")} take${unlisted.length === 1 ? "s" : ""} the number ${number} of the applied duplicates in ${MIGRATION_BASELINE}; a new migration takes the next free number (rename it before it is applied anywhere), the baseline is closed`,
      );
    else
      out.push(
        `prisma/migrations: ${names.join(" and ")} share the number ${number}; give the newer one the next free number. Not yet applied anywhere: rename the folder. Already applied on a database: keep both and list their exact folder names in ${MIGRATION_BASELINE} (a closed list of applied duplicates; never rename an applied migration, Prisma would run it again)`,
      );
  }
  return out;
}
