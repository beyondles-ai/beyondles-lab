/**
 * Block 22 of the frame check: deploy and shell scripts (docs/FRAME.md 7).
 *
 * Read on every tracked `*.sh` under ops/, docker/ and scripts/ and on
 * docker/Dockerfile, after joining backslash-continued lines and dropping
 * comment lines:
 *
 *   flock -n / --nonblock    a lock that skips silently hides a deploy that never ran;
 *                            wait with a timeout (flock -w <s>) and log when giving up
 *   pg_dump / mysqldump      only through the host's encrypted pre-deploy-dump.sh
 *                            (the same joined line calls it); a plain dump lies
 *                            unencrypted on the host
 *   production migrate       every ops/deploy/*production*.sh that runs `migrate
 *                            deploy` dumps first (`pre-deploy-dump.sh dump` before it)
 *   seed                     ops/** and the Dockerfile never seed (db:seed, prisma db
 *                            seed, npm run seed): a seed on a server writes demo data
 *                            into a customer database
 *   docker restart           ops/** never restarts a container: a restart keeps the old
 *                            environment; `up -d` recreates it with the new one
 *   git clean                ops/** never runs git clean: it deletes the untracked .env
 */

/** `[{ line, n }]`: continued lines joined (n = first line), comment lines dropped. */
export function joinedLines(text) {
  const raw = String(text).replace(/\r\n/g, "\n").split("\n");
  const out = [];
  for (let i = 0; i < raw.length; i += 1) {
    if (/^\s*#/.test(raw[i])) continue;
    const start = i + 1;
    let line = raw[i];
    while (/\\\s*$/.test(line) && i + 1 < raw.length) {
      i += 1;
      line = line.replace(/\\\s*$/, " ") + (/^\s*#/.test(raw[i]) ? "" : raw[i]);
    }
    out.push({ line, n: start });
  }
  return out;
}

/** Does a joined line run flock without waiting? */
export function nonBlockingFlock(line) {
  for (const m of line.matchAll(/\bflock\b([^|;&]*)/g)) {
    const tokens = m[1].trim().split(/\s+/);
    if (
      tokens.some(
        (t) =>
          t === "-n" ||
          t === "--nonblock" ||
          t === "--nb" ||
          /^-[a-zA-Z]*n[a-zA-Z]*$/.test(t),
      )
    )
      return true;
  }
  return false;
}

const DUMP = /\b(pg_dump|pg_dumpall|mysqldump)\b/;
const ARCHIVE = /\b(tar|zip|7z)\b/;
const SECRET_OR_FILES = /(^|[\s/"'])\.env\b|\bstorage\b/;

/**
 * Is every match of `what` on the line the command of a host dump call
 * (`pre-deploy-dump.sh dump <dir> -- <command>`) in its own command segment?
 * The call must come first in the segment: a dump next to the call
 * (`echo pre-deploy-dump.sh; pg_dump > x`, `... -- true && pg_dump`) or after
 * a comment does not count. This is the one supported way for a deploy dump
 * and for a Lab's daily full backup (database, storage, .env): encrypted by
 * the host, never on disk in plain text, aged out after 7 days.
 */
export function throughHostDump(line, what) {
  const code = line.replace(/(^|\s)#.*$/, "$1");
  if (!new RegExp(what.source).test(code)) return false;
  // The stream must reach the host script only: a copy into a file on the way
  // (`> /tmp/x`, `tee x`) would lie there in plain text.
  if (/\btee\b|\d?>>?\s*(?!&|\/dev\/null\b)["']?[\w$/~.{-]/.test(code)) return false;
  const segments = code.split(/;|&&|\|\||(?<![|>])\|(?!\|)|&(?![>&])/);
  return segments.every((seg) => {
    const at = seg.search(new RegExp(what.source));
    return at < 0 || /pre-deploy-dump\.sh["']?\s+dump\s+\S+\s+--\s/.test(seg.slice(0, at));
  });
}

const SEED = /\bdb:seed\b|\bprisma\s+db\s+seed\b|\bnpm\s+run\s+seed\b/;
const RESTART = /(^|\s)restart(\s|$)/;
const DOCKERISH = /\bdocker\b|COMPOSE/;
const GIT_CLEAN = /\bgit\s+clean\b/;

export function deployFindings(ctx) {
  const files = ["ops", "docker", "scripts"]
    .flatMap((d) => ctx.under(d, /\.sh$/))
    .concat(
      ctx.files.includes("docker/Dockerfile") ? ["docker/Dockerfile"] : [],
    );
  const out = [];
  for (const rel of [...new Set(files)]) {
    const lines = joinedLines(ctx.read(rel));
    const inOps = rel.startsWith("ops/");
    for (const { line, n } of lines) {
      if (nonBlockingFlock(line))
        out.push(
          `${rel}:${n}: flock without waiting skips silently; use flock -w <seconds> and log the skip (e.g. || { echo "... still locked, skipped" >>"$LOG"; exit 0; })`,
        );
      if (DUMP.test(line) && !throughHostDump(line, DUMP))
        out.push(
          `${rel}:${n}: a database dump outside pre-deploy-dump.sh; dump only through the host's encrypted /opt/scripts/pre-deploy-dump.sh dump <dir> -- <dump command>`,
        );
      if (ARCHIVE.test(line) && SECRET_OR_FILES.test(line) && !throughHostDump(line, ARCHIVE))
        out.push(
          `${rel}:${n}: an archive of .env or the storage outside pre-deploy-dump.sh; a backup of files goes through /opt/scripts/pre-deploy-dump.sh dump <dir> -- tar -cf - ... (encrypted, aged out)`,
        );
      if ((inOps || rel === "docker/Dockerfile") && SEED.test(line))
        out.push(
          `${rel}:${n}: seeds a database; servers never seed (demo data would land in a customer database)`,
        );
      if (inOps && RESTART.test(line) && DOCKERISH.test(line))
        out.push(
          `${rel}:${n}: restarts a container; a restart keeps the old environment. Use "docker compose ... up -d <service>"`,
        );
      if (inOps && GIT_CLEAN.test(line))
        out.push(
          `${rel}:${n}: git clean deletes the untracked .env of the server; never run it in a deploy script`,
        );
    }
    if (/^ops\/deploy\/[^/]*production[^/]*\.sh$/.test(rel)) {
      const migrate = lines.find(({ line }) =>
        /\bmigrate\s+deploy\b/.test(line),
      );
      if (migrate) {
        const dump = lines.find(({ line }) =>
          /pre-deploy-dump\.sh\s+dump\b/.test(line),
        );
        if (!dump || dump.n > migrate.n)
          out.push(
            `${rel}:${migrate.n}: migrate deploy without a pre-deploy dump before it; call /opt/scripts/pre-deploy-dump.sh dump first`,
          );
      }
    }
  }
  return out;
}
