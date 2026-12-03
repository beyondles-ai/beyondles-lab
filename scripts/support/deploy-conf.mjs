/**
 * Block 22 of the frame check, part two: the Lab-owned deploy settings
 * `ops/deploy/deploy.conf` (docs/FRAME.md 7, "Deploys").
 *
 * The two deploy scripts are frame files (byte for byte, block 18) and read
 * only this file. Checked here:
 *
 *   present        a Lab with ops/deploy/*.sh has ops/deploy/deploy.conf
 *   keys           only `services=` and `mail=`, each at most once
 *   services       names of services in docker/docker-compose.yml, not `app`,
 *                  `postgres` or a one-shot `profiles:` service; a typo would
 *                  leave old code running against a migrated database
 *   same image     every service of docker/docker-compose.yml without
 *                  `profiles:` that builds from the repo (any `build:`, also
 *                  a second Dockerfile) or runs the app's image is listed
 *                  (else it keeps the OLD image)
 *   mail           `yes` or `no`; `no` only while no code under src/ (outside
 *                  src/lib/platform/) calls sendMail or sendCustomerMail
 *   require        optional, comma-separated names of host settings the Lab
 *                  cannot run without (the production deploy stops before
 *                  the dump when one is missing or empty); each a setting
 *                  name (upper-case letters, digits, underscore), listed
 *                  once, and used in the Lab's code or in .env.example
 */
import { codeLines } from "./driver.mjs";
import { composeServices } from "./hygiene.mjs";

const CONF = "ops/deploy/deploy.conf";
const COMPOSE = "docker/docker-compose.yml";
const KEYS = new Set(["services", "mail", "require"]);
const SETTING = /^[A-Z_][A-Z0-9_]*$/;
const NAME = /^[a-z0-9][a-z0-9_-]*$/;

/** `{ key: { value, n } }` and the findings of the format. */
export function parseDeployConf(text) {
  const values = {};
  const out = [];
  String(text)
    .replace(/\r\n/g, "\n")
    .split("\n")
    .forEach((raw, i) => {
      const line = raw.replace(/#.*$/, "").trim();
      if (!line) return;
      const m = /^([a-z_]+)\s*=\s*(.*)$/.exec(line);
      if (!m || !KEYS.has(m[1])) {
        out.push(`${CONF}:${i + 1}: unknown line "${line}"; only services=, mail= and require= belong here`);
        return;
      }
      if (values[m[1]]) out.push(`${CONF}:${i + 1}: ${m[1]}= is set twice; set it once`);
      values[m[1]] = { value: m[2].trim(), n: i + 1 };
    });
  return { values, out };
}

function serviceFacts(text) {
  return composeServices(text).map((svc) => {
    const body = svc.lines.map((l) => l.line).join("\n");
    return {
      name: svc.name,
      profiles: /^\s+profiles:/m.test(body),
      // Any `build:` builds the Lab's own code (docker/Dockerfile or another file of the repo).
      buildsDockerfile: /^\s+build:/m.test(body),
      image: (/^\s+image:\s*["']?([^"'\s]+)/m.exec(body) ?? [])[1] ?? null,
      target: (/^\s+target:\s*["']?([\w-]+)/m.exec(body) ?? [])[1] ?? null,
    };
  });
}

const MAIL_CALL = /\b(sendMail|sendCustomerMail)\s*\(/;

export function deployConfFindings(ctx) {
  const scripts = ctx.under("ops/deploy", /\.sh$/);
  if (!scripts.length) return [];
  if (!ctx.files.includes(CONF))
    return [`${CONF}: missing; the deploy scripts read the Lab's extra services and its mail declaration from it (take the template's file)`];
  const { values, out } = parseDeployConf(ctx.read(CONF));

  const services = ctx.files.includes(COMPOSE) ? serviceFacts(ctx.read(COMPOSE)) : [];
  const byName = new Map(services.map((s) => [s.name, s]));
  const listed = (values.services?.value ?? "").split(/\s+/).filter(Boolean);
  const n = values.services?.n ?? 1;
  for (const name of listed) {
    const svc = byName.get(name);
    if (!NAME.test(name) || !svc)
      out.push(`${CONF}:${n}: services names "${name}", which is no service of ${COMPOSE}`);
    else if (name === "app" || name === "postgres")
      out.push(`${CONF}:${n}: services names "${name}"; the scripts handle it themselves, list only the extra services`);
    else if (svc.profiles)
      out.push(`${CONF}:${n}: services names "${name}", a one-shot service with profiles:; list only services that keep running`);
  }
  if (new Set(listed).size !== listed.length) out.push(`${CONF}:${n}: services names a service twice`);
  const app = byName.get("app");
  for (const svc of services) {
    if (svc.name === "app" || svc.name === "postgres" || svc.profiles || listed.includes(svc.name)) continue;
    const sameImage = svc.buildsDockerfile || (app?.image && svc.image === app.image);
    if (sameImage)
      out.push(
        `${CONF}:${n}: ${COMPOSE} service "${svc.name}" runs the Lab's image but is not in services=; without it a deploy keeps its old code running (or never starts it)`,
      );
  }

  const mail = values.mail?.value ?? "yes";
  if (mail !== "yes" && mail !== "no")
    out.push(`${CONF}:${values.mail?.n ?? 1}: mail= must be yes or no, not "${mail}"`);
  if (mail === "no") {
    for (const rel of ctx.under("src", /\.(ts|tsx|mjs|js)$/)) {
      if (rel.startsWith("src/lib/platform/")) continue;
      const hit = codeLines(ctx.read(rel)).find(({ line }) => MAIL_CALL.test(line));
      if (hit)
        out.push(
          `${rel}:${hit.n}: sends mail although ${CONF} declares mail=no; set mail=yes (the production deploy then checks the mail door)`,
        );
    }
  }
  out.push(...requireFindings(ctx, values.require));
  return out;
}

const CODE_ROOTS = ["src", "scripts", "docker", "prisma"];

/** `require=`: names of settings, each listed once and used somewhere in the Lab. */
function requireFindings(ctx, entry) {
  if (!entry) return [];
  const out = [];
  const names = entry.value.split(",").map((name) => name.trim()).filter(Boolean);
  const used = (name) => {
    const word = new RegExp(`\\b${name}\\b`);
    if (ctx.files.includes(".env.example") && ctx.read(".env.example").split(/\r?\n/).some((l) => word.test(l))) return true;
    return CODE_ROOTS.some((root) =>
      ctx.under(root, /\.(ts|tsx|mjs|js|cjs|sh|ya?ml)$/).some((rel) => {
        const text = ctx.read(rel);
        if (!word.test(text)) return false;
        if (/\.(sh|ya?ml)$/.test(rel)) return true;
        return codeLines(text).some(({ line }) => word.test(line));
      }),
    );
  };
  for (const name of names) {
    if (!SETTING.test(name))
      out.push(`${CONF}:${entry.n}: require names "${name}", which is not a setting name (upper-case letters, digits, underscore); list names of settings in the host's .env`);
    else if (!used(name))
      out.push(`${CONF}:${entry.n}: require names "${name}", which appears nowhere in the Lab's code or .env.example; a typo would stop every production deploy`);
  }
  if (new Set(names).size !== names.length) out.push(`${CONF}:${entry.n}: require names a setting twice; list it once`);
  return out;
}
