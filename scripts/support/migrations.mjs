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
 *   { "appliedDuplicates": ["20261007120000_add_reports", "20261007120000_add_tags"] }
 *
 * A number passes when EVERY folder that carries it is listed. The list may
 * hold only folders that exist and share their number with another folder;
 * a new folder with a listed number still fails. Nothing else can be waived
 * there, and no other block reads the file.
 *
 * The list is append-only against the base branch: with a base branch
 * (`--base <branch>`, or GITHUB_BASE_REF in a pull request) every listed
 * folder must already exist there, because only a merged migration can have
 * been applied. A pair that is new in this change cannot hide in the list.
 * Without a base branch (a local run) that part is left to the pull request.
 *
 * A release pull request (head `develop`, base `main`) reads develop instead
 * of main: the listed folders were checked when they entered develop and are
 * applied on staging, while main gets them only with this release. Read
 * against main, every applied pair would look "new in this change" and the
 * release could never pass.
 */
import { spawnSync } from "node:child_process";

export const MIGRATION_FOLDER = /^\d+_[a-z0-9_]+$/;

/**
 * The branch block 24 reads the baseline against, or undefined (local run).
 * `--base <branch>` wins; otherwise, for this checkout only (no `--root`),
 * the pull request's base branch, or develop when the head is develop (a
 * release pull request).
 *
 * @param {{ base?: string, root?: string }} args
 * @param {Record<string, string | undefined>} [env]
 */
export function migrationBaseBranch(args, env = process.env) {
  if (args.base) return args.base;
  if (args.root !== undefined) return undefined;
  if (env.GITHUB_HEAD_REF === "develop" && env.GITHUB_BASE_REF)
    return "develop";
  return env.GITHUB_BASE_REF || undefined;
}

/**
 * The migration folders on the base branch: `{ ref, folders: Set }`, or
 * `{ ref, error }` when git cannot read it. `origin/<base>` first, then
 * `<base>` itself. `run` replaces spawnSync (tests).
 *
 * @param {string} root
 * @param {string} base
 * @param {(cmd: string, args: string[], options: { encoding: "utf8" }) => { status: number | null, stdout?: unknown, stderr?: unknown }} [run]
 */
export function baseMigrationFolders(root, base, run = spawnSync) {
  const branch = base.replace(/^refs\/heads\//, "");
  let lastError = "";
  for (const ref of [`origin/${branch}`, branch]) {
    const r = run(
      "git",
      [
        "-C",
        root,
        "ls-tree",
        "-r",
        "--name-only",
        ref,
        "--",
        "prisma/migrations",
      ],
      { encoding: "utf8" },
    );
    if (r.status === 0)
      return {
        ref,
        folders: new Set(
          String(r.stdout)
            .split(/\r?\n/)
            .map((l) => l.trim().split("/"))
            .filter((parts) => parts.length >= 4)
            .map((parts) => parts[2]),
        ),
      };
    lastError = String(r.stderr ?? "")
      .trim()
      .split(/\r?\n/)[0];
  }
  return { ref: `origin/${branch}`, error: lastError || "git ls-tree failed" };
}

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
  // `ctx.migrationBase`: undefined = no base branch (local run).
  const base = ctx.migrationBase;
  if (base?.error)
    out.push(
      `block 24 cannot read the migrations of the base branch ${base.ref} (${base.error}); fetch it first (git fetch origin <base>), so the baseline can be checked against what is merged`,
    );
  const onBase = base?.folders ? (name) => base.folders.has(name) : null;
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
    else if (onBase && !onBase(name))
      out.push(
        `${MIGRATION_BASELINE} lists ${name}, which is new in this change (not on ${base.ref}): the baseline lists only migrations already merged (applied); give the new one the next free number and remove the line`,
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
    else if (onBase && !names.every(onBase))
      out.push(
        `prisma/migrations: ${names.join(" and ")} share the number ${number}; ${names.filter((n) => !onBase(n)).join(" and ")} ${names.filter((n) => !onBase(n)).length === 1 ? "is" : "are"} new in this change (not on ${base.ref}), so not applied anywhere yet: rename the new folder to the next free number`,
      );
    else
      out.push(
        `prisma/migrations: ${names.join(" and ")} share the number ${number}; give the newer one the next free number. Not yet applied anywhere: rename the folder. Both already merged and applied on a database: keep both and list their exact folder names in ${MIGRATION_BASELINE} (a closed list of applied duplicates; never rename an applied migration, Prisma would run it again)`,
      );
  }
  return out;
}
