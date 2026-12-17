import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { DEFAULT_POOL_MAX, poolMax } from "@/lib/db";
import { PRE_DEPLOY_DUMP_MAX_DAYS } from "@/server/retention/registry";

/**
 * Two traps between "is in .env.example" and "arrives in the running
 * process". Both snapped once, both were invisible.
 *
 * 1. `docker compose --env-file .env` fills only the placeholders IN the
 *    Compose file — the container gets exactly what `environment:` lists. A
 *    variable the code reads that is missing there is silently unset.
 * 2. An EMPTY value is not a missing value (`Number("")` is 0).
 */

const root = path.resolve(__dirname, "..", "..");

/** The `environment:` block of one Compose service. */
function serviceEnvironmentBlock(service: string): string {
  const text = readFileSync(path.join(root, "docker", "docker-compose.yml"), "utf8");
  const start = text.indexOf(`\n  ${service}:`);
  expect(start, `service \`${service}\` not found in docker-compose.yml`).toBeGreaterThan(-1);
  const rest = text.slice(start + 1);
  const end = rest.search(/\n {2}[a-z][a-z0-9_-]*:\n|\n[a-z][a-z0-9_-]*:\n/);
  const block = end === -1 ? rest : rest.slice(0, end);
  const envStart = block.indexOf("environment:");
  expect(envStart, `\`${service}\` has no environment block`).toBeGreaterThan(-1);
  return block.slice(envStart);
}

function appEnvironmentBlock(): string {
  return serviceEnvironmentBlock("app");
}

function passes(block: string, name: string): boolean {
  return new RegExp(`^\\s+${name}:`, "m").test(block);
}

/** Variables the code reads that DELIBERATELY do not go into the container. */
const NOT_IN_CONTAINER = new Map<string, string>([
  ["NODE_ENV", "set by the runtime image (Dockerfile)."],
  ["NEXT_RUNTIME", "set by Next.js itself."],
  ["JWT_SECRET", "must never be on a server — production asks the Suite."],
  ["ALLOW_LOCAL_JWT", "the switch for CI/E2E/local only, never for a server."],
  ["PORT", "set by the runtime image (PORT=3000), locally by scripts/start.mjs."],
  ["HOSTNAME", "set by the runtime image."],
]);

/**
 * Variables read by code that runs in the `toolchain` container (jobs from
 * the host's cron) and that DELIBERATELY are not passed to it.
 */
const NOT_IN_TOOLCHAIN = new Map<string, string>([
  ["NODE_ENV", "set by the image; jobs do not switch on it."],
  ["JWT_SECRET", "must never be on a server."],
  ["ALLOW_LOCAL_JWT", "the switch for CI and local development only."],
  ["NEXT_PUBLIC_APP_URL", "read only at app start by the registry call (src/lib/platform/register.ts), never by a job."],
  ["PLATFORM_EXPORT_KEY", "read by the contract check only (src/server/jobs/contract-edges.ts), which runs in GitHub Actions with repo secrets."],
  ["CONTRACT_ORGANISATION_ID", "contract check only (GitHub Actions secret)."],
  ["CONTRACT_LAB_URL", "contract check only (GitHub Actions secret)."],
  ["TSX_ENTRY_LOAD_CHECK", "set only by the load test (tests/support/tsx-entry-load.ts), never on a server."],
]);

/**
 * Variables read in this repo that are no setting of the Lab's servers and
 * so are not in `.env.example`.
 */
const NOT_IN_ENV_EXAMPLE = new Map<string, string>([
  ["NODE_ENV", "set by the runtime."],
  ["NEXT_RUNTIME", "set by Next.js itself."],
  ["PORT", "set by the runtime image, locally by scripts/start.mjs."],
  ["HOSTNAME", "set by the runtime image."],
  ["TSX_ENTRY_LOAD_CHECK", "set only by the load test of tsx entries (tests/support/tsx-entry-load.ts)."],
  ["GITHUB_BASE_REF", "set by GitHub Actions on a pull request; only the frame check reads it (block 24 baseline, release rules)."],
  ["EXAMPLELAB_URL", "setting of the local MCP client (mcp/README.md), lives in the MCP config of the agent."],
  ["EXAMPLELAB_API_KEY", "setting of the local MCP client (mcp/README.md), lives in the MCP config of the agent."],
  ["EXAMPLELAB_TIMEOUT_MS", "setting of the local MCP client (mcp/README.md), lives in the MCP config of the agent."],
]);

function sourceFiles(rel: string, pattern: RegExp, skip: string[] = []): string[] {
  const start = path.join(root, rel);
  // A Lab whose jobs run in a queue worker may have no scripts/run-job.ts.
  if (!existsSync(start)) return [];
  const files: string[] = [];
  const collect = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const relative = path.relative(root, full).split(path.sep).join("/");
      if (entry.name === "node_modules" || skip.some((s) => relative === s || relative.startsWith(`${s}/`))) continue;
      if (entry.isDirectory()) collect(full);
      else if (pattern.test(entry.name)) files.push(full);
    }
  };
  if (statSync(start).isDirectory()) collect(start);
  else files.push(start);
  return files;
}

/**
 * Names read as `process.env.NAME` and, with `envParameter`, also as
 * `env.NAME` (functions that take the environment as a parameter, default
 * `process.env`).
 */
function namesRead(files: string[], envParameter = false): string[] {
  const names = new Set<string>();
  const pattern = envParameter ? /(?:process\.env|\benv)\.([A-Z][A-Z0-9_]*)/g : /process\.env\.([A-Z][A-Z0-9_]*)/g;
  for (const file of files) {
    const content = readFileSync(file, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/.*$/gm, "$1");
    for (const hit of content.matchAll(pattern)) names.add(hit[1]);
  }
  return [...names].sort();
}

/** Code of the `app` service: all of src, except an extra service's own folder (see EXTRA_SERVICES). */
function variablesRead(): string[] {
  return namesRead(sourceFiles("src", /\.(ts|tsx)$/, EXTRA_SERVICE_DIRS));
}

/** Everything in the repo that reads the environment: the app, the scripts, the MCP client. */
function variablesReadAnywhere(): string[] {
  return namesRead([
    ...sourceFiles("src", /\.(ts|tsx)$/),
    ...sourceFiles("scripts", /\.(ts|mjs|js)$/, ["scripts/support"]),
    ...sourceFiles("mcp", /\.(ts|mjs|js)$/),
  ]);
}

/** Code that runs in the `toolchain` container: the jobs and what they use. */
const TOOLCHAIN_CODE = ["src/server/jobs", "src/server/retention", "src/lib/platform", "src/lib/db.ts", "scripts/run-job.ts"];

function variablesReadByJobs(): string[] {
  return namesRead(
    TOOLCHAIN_CODE.map((rel) => sourceFiles(rel, /\.(ts|tsx)$/)).flat(),
    true,
  );
}

/**
 * Long-running services besides `app` and `toolchain` (a queue `worker`, a
 * `jobs` runner): each names its entry file, in its Compose block (command,
 * health check) or in the CMD of the Dockerfile stage it builds. Pure, so the
 * fixtures below can feed it.
 */
function extraServices(compose: string, dockerfile: string): { service: string; entry: string }[] {
  const out: { service: string; entry: string }[] = [];
  const heads = [...compose.matchAll(/^ {2}([a-z][a-z0-9_-]*):\s*$/gm)];
  const top = compose.search(/^volumes:|^networks:/m);
  heads.forEach((m, i) => {
    const service = m[1];
    if (top !== -1 && m.index > top) return;
    if (["app", "toolchain", "postgres", "redis"].includes(service)) return;
    const block = compose.slice(m.index, heads[i + 1]?.index ?? (top === -1 ? compose.length : top));
    let entry = /\bsrc\/[\w./-]+\.ts\b/.exec(block)?.[0];
    const target = /^\s+target:\s*([\w-]+)/m.exec(block)?.[1];
    if (!entry && target) {
      const stage = new RegExp(String.raw`^FROM\s+\S+\s+AS\s+${target}\s*$([\s\S]*?)(?=^FROM\s|$(?![\s\S]))`, "mi").exec(dockerfile);
      entry = stage ? /\bsrc\/[\w./-]+\.ts\b/.exec(stage[1])?.[0] : undefined;
    }
    if (entry) out.push({ service, entry });
  });
  return out;
}

/** The repo files an entry file reaches through its imports (`@/` and relative). */
function importClosure(entry: string): string[] {
  const seen = new Set<string>();
  const resolve = (from: string, spec: string): string | undefined => {
    const base = spec.startsWith("@/") ? path.join(root, "src", spec.slice(2)) : spec.startsWith(".") ? path.resolve(path.dirname(from), spec) : undefined;
    if (!base) return undefined;
    return [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")].find((f) => existsSync(f) && statSync(f).isFile());
  };
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g)) {
      const next = resolve(file, m[1]);
      if (next) visit(next);
    }
  };
  const start = path.join(root, entry);
  if (existsSync(start)) visit(start);
  return [...seen];
}

function readText(rel: string): string {
  const full = path.join(root, rel);
  return existsSync(full) ? readFileSync(full, "utf8") : "";
}

const EXTRA_SERVICES = extraServices(readText("docker/docker-compose.yml"), readText("docker/Dockerfile"));
/** Folders that hold only an extra service's own code: not read by `app`. */
const EXTRA_SERVICE_DIRS = EXTRA_SERVICES.map((s) => path.posix.dirname(s.entry)).filter((d) => d !== "src");

describe("several services: each variable against the service whose code reads it", () => {
  const compose = [
    "services:",
    "  postgres:",
    "    image: postgres",
    "  app:",
    "    environment:",
    "  worker:",
    "    build:",
    "      target: worker",
    "  jobs:",
    '    command: ["node_modules/.bin/tsx", "src/jobs/runner.ts"]',
    "  toolchain:",
    "    environment:",
    "volumes:",
    "  data:",
  ].join("\n");
  const dockerfile = 'FROM node:22 AS deps\nFROM deps AS worker\nCMD ["npx", "tsx", "src/worker/index.ts"]\nFROM deps AS runtime\nCMD ["node", "server.js"]\n';

  it("finds each extra service with its entry, from its command or its Dockerfile stage", () => {
    expect(extraServices(compose, dockerfile)).toEqual([
      { service: "worker", entry: "src/worker/index.ts" },
      { service: "jobs", entry: "src/jobs/runner.ts" },
    ]);
  });

  it("finds none in a stack with only app and toolchain, and ignores a service without an entry", () => {
    expect(extraServices("services:\n  app:\n    image: x\n  toolchain:\n    image: y\n", dockerfile)).toEqual([]);
    expect(extraServices("services:\n  cache:\n    image: redis\n", "")).toEqual([]);
  });

  it("this repo: every variable an extra service's code reads is passed to that service", () => {
    for (const { service, entry } of EXTRA_SERVICES) {
      const env = serviceEnvironmentBlock(service);
      const missing = namesRead(importClosure(entry)).filter((name) => !NOT_IN_CONTAINER.has(name) && !passes(env, name));
      expect(missing, `read by ${entry} but not passed to service ${service}: ${missing.join(", ")}`).toEqual([]);
    }
  });
});

describe("docker-compose passes every variable the code reads", () => {
  it("the door variables are visible to this guard at all", () => {
    const read = variablesRead();
    expect(read).toContain("PLATFORM_API_URL");
    expect(read).toContain("PLATFORM_API_KEY");
    expect(read).toContain("NEXT_PUBLIC_PLATFORM_URL");
    expect(variablesReadByJobs()).toContain("BRAIN_API_URL");
  });

  it("no variable read by the code is missing in the container", () => {
    const env = appEnvironmentBlock();
    const missing = variablesRead().filter((name) => !NOT_IN_CONTAINER.has(name) && !passes(env, name));
    expect(missing, `read by the code but not passed to service app: ${missing.join(", ")}`).toEqual([]);
  });

  it("no variable read by a job is missing in the toolchain container", () => {
    const env = serviceEnvironmentBlock("toolchain");
    const missing = variablesReadByJobs().filter((name) => !NOT_IN_TOOLCHAIN.has(name) && !passes(env, name));
    expect(missing, `read by job code but not passed to service toolchain: ${missing.join(", ")}`).toEqual([]);
  });

  it("both containers exist: the app and the toolchain that runs migrations and jobs", () => {
    expect(appEnvironmentBlock()).toContain("DATABASE_URL:");
    expect(serviceEnvironmentBlock("toolchain")).toContain("DATABASE_URL:");
  });

  it("no forbidden variable is passed to either container", () => {
    for (const service of ["app", "toolchain"]) {
      const env = serviceEnvironmentBlock(service);
      for (const name of ["JWT_SECRET", "ALLOW_LOCAL_JWT", "PLATFORM_SSO_URL"]) {
        expect(passes(env, name), `${name} must not be passed to ${service} in docker-compose.yml`).toBe(false);
      }
    }
  });

  it("every variable read in src, scripts and mcp is explained in .env.example", () => {
    const example = readFileSync(path.join(root, ".env.example"), "utf8");
    const missing = variablesReadAnywhere().filter((name) => !NOT_IN_ENV_EXAMPLE.has(name) && !example.includes(name));
    expect(missing, `not explained in .env.example: ${missing.join(", ")}`).toEqual([]);
  });
});

describe("poolMax", () => {
  it("takes a valid number and falls back otherwise", () => {
    expect(poolMax("8")).toBe(8);
    expect(poolMax(undefined)).toBe(DEFAULT_POOL_MAX);
    expect(poolMax("")).toBe(DEFAULT_POOL_MAX);
    for (const v of ["eight", "0", "-5", "2.5", "NaN"]) expect(poolMax(v)).toBe(DEFAULT_POOL_MAX);
  });
});

/**
 * The production deploy writes a full dump of ALL tenants before every
 * migration. Erasure (tenant/member delete, retention redaction) only touches
 * the live database, so these dumps must be closed to "other" users of the
 * host, must age out on a fixed clock and must be named in docs/RETENTION.md.
 * The script does not write the dump itself: it calls the shared script of
 * the Labs host (/opt/scripts/pre-deploy-dump.sh, maintained centrally), which
 * encrypts, closes folder and file and has no plaintext fallback.
 */
describe("pre-deploy safety dumps", () => {
  const script = () => readFileSync(path.join(root, "ops", "deploy", "production-deploy.sh"), "utf8");

  /** One shell function of the script, verbatim. */
  const shellFunction = (name: string) => {
    const hit = script().match(new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}$`, "m"));
    expect(hit, `function ${name} not found in production-deploy.sh`).not.toBeNull();
    return hit![0];
  };

  // Via stdin: a Windows path means nothing to a WSL bash. /usr/bin first:
  // on Windows the inherited PATH would find find.exe before GNU find.
  const runBash = (body: string) =>
    spawnSync("bash", ["-s"], { input: `export PATH="/usr/bin:/bin:$PATH"\n${body}\n`, encoding: "utf8" });
  const bashWorks = (() => {
    let works: boolean | undefined;
    return () => (works ??= runBash("echo ok").stdout?.trim() === "ok");
  })();

  it("takes the dump through the shared encrypted script, before the migration", () => {
    const text = script();
    const call = text.search(/^PRE_DEPLOY_DUMP_MAX_DAYS="\$DUMP_MAX_DAYS" \/opt\/scripts\/pre-deploy-dump\.sh dump "\$BACKUPS" -- \\$/m);
    expect(call, "production-deploy.sh does not call pre-deploy-dump.sh").toBeGreaterThan(-1);
    expect(text.indexOf("pg_dump", call)).toBeGreaterThan(call);
    expect(call).toBeLessThan(text.indexOf("prisma migrate deploy"));
    // `set -e` stops the deploy when the shared script fails; nothing may swallow that.
    expect(text).toMatch(/^set -euo pipefail$/m);
    expect(text).not.toMatch(/pre-deploy-dump\.sh[^\n]*\|\| true/);
  });

  it("never writes a plaintext dump or encrypts on its own", () => {
    const text = script();
    // No redirect of pg_dump into a file, no own age call, no own file mode.
    expect(text).not.toMatch(/pg_dump[^\n]*>/);
    expect(text).not.toMatch(/\bage -[rR]\b/);
    expect(text).not.toMatch(/chmod 6[0-9]{2} "\$DUMP"/);
    expect(text).not.toContain("PRE_DEPLOY_AGE_RECIPIENT");
  });

  it("prunes dumps by age in minutes (find -mtime drops the fractional day), also without a deploy", () => {
    const text = script();
    expect(text).toMatch(/-name 'pre-deploy-\*\.dump\*' -mmin \+\$\(\(DUMP_MAX_DAYS \* 1440\)\) -delete/);
    expect(text).not.toMatch(/^\s*find [^\n]*-mtime/m);
    expect(text).toContain(`\${PRE_DEPLOY_DUMP_MAX_DAYS:-${PRE_DEPLOY_DUMP_MAX_DAYS}}`);
    expect(text).toMatch(/"\$\{1:-\}" = "--prune-dumps"/);
  });

  it("deletes a dump as soon as it is older than the maximum age, not a day later", { timeout: 60_000 }, () => {
    if (!bashWorks()) return; // no bash on this machine
    const check = runBash(
      [
        "set -euo pipefail", // as in the script
        'BACKUPS="$(mktemp -d)"',
        `DUMP_MAX_DAYS=${PRE_DEPLOY_DUMP_MAX_DAYS}`,
        "now=$(date +%s)",
        // just over the limit (with -mtime +N this one survived a whole day)
        `touch -d "@$((now - ${PRE_DEPLOY_DUMP_MAX_DAYS} * 86400 - 600))" "$BACKUPS/pre-deploy-old.dump"`,
        `touch -d "@$((now - ${PRE_DEPLOY_DUMP_MAX_DAYS} * 86400 - 600))" "$BACKUPS/pre-deploy-old.dump.age"`,
        // just under the limit
        `touch -d "@$((now - ${PRE_DEPLOY_DUMP_MAX_DAYS} * 86400 + 3600))" "$BACKUPS/pre-deploy-young.dump"`,
        // not a pre-deploy dump
        `touch -d "@$((now - 30 * 86400))" "$BACKUPS/other.dump"`,
        shellFunction("prune_dumps"),
        "prune_dumps",
        'ls "$BACKUPS" | sort | tr "\\n" " "',
        'rm -rf "$BACKUPS"',
        // the daily cron call on a folder without dumps must not fail
        'BACKUPS="$(mktemp -d)"',
        "prune_dumps",
        'rmdir "$BACKUPS"',
      ].join("\n"),
    );
    expect(check.status, check.stderr).toBe(0);
    expect(check.stdout.trim()).toBe("other.dump pre-deploy-young.dump");
  });

  it("reads host settings from the .env like docker compose: quotes, CRLF and comments dropped", { timeout: 60_000 }, () => {
    if (!bashWorks()) return; // no bash on this machine
    const check = runBash(
      [
        'REPO="$(mktemp -d)"',
        `printf '%s\\r\\n' 'ZZ_DQ="age1abc"' 'ZZ_NUM=14 # days' "export ZZ_SQ='x y'" 'ZZ_EMPTY=' > "$REPO/.env"`,
        "printf 'ZZ_LF=plain\\n' >> \"$REPO/.env\"",
        shellFunction("host_setting"),
        'for k in ZZ_DQ ZZ_NUM ZZ_SQ ZZ_EMPTY ZZ_LF ZZ_MISSING; do printf "%s=[%s]\\n" "$k" "$(host_setting $k)"; done',
        'rm -rf "$REPO"',
      ].join("\n"),
    );
    expect(check.status, check.stderr).toBe(0);
    expect(check.stdout.trim().split("\n")).toEqual([
      "ZZ_DQ=[age1abc]",
      "ZZ_NUM=[14]",
      "ZZ_SQ=[x y]",
      "ZZ_EMPTY=[]",
      "ZZ_LF=[plain]",
      "ZZ_MISSING=[]",
    ]);
  });

  it("docs/RETENTION.md names the dumps and their real maximum age (limit plus the daily check)", () => {
    const doc = readFileSync(path.join(root, "docs", "RETENTION.md"), "utf8");
    expect(doc).toContain("pre-deploy");
    expect(doc).toContain(`\`PRE_DEPLOY_DUMP_MAX_DAYS\` (days, default ${PRE_DEPLOY_DUMP_MAX_DAYS})`);
    expect(doc).toContain(`can remain in internal safety backups for at most ${PRE_DEPLOY_DUMP_MAX_DAYS + 1} days`);
    expect(doc).toContain("stored encrypted only (`.dump.age`");
    expect(doc).toContain("the folder is 700 and the dumps are 600");
  });

  // Starting bash (WSL on Windows) can take seconds on a busy machine.
  it("the script is valid bash", { timeout: 30_000 }, () => {
    // Via stdin: a Windows path means nothing to a WSL bash.
    const check = spawnSync("bash", ["-n"], { input: script(), encoding: "utf8" });
    if (check.error) return; // no bash on this machine
    expect(check.status, check.stderr).toBe(0);
  });
});
