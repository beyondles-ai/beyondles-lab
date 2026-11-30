/**
 * Build and image hygiene of the frame check (docs/FRAME.md 7):
 *
 *  12  third-party images pinned by digest (Dockerfile FROM, Compose and CI image:)
 *  19  runtime pins: package.json engines.node and engines.npm; every Dockerfile
 *      `FROM node:<v>` and every workflow `node-version:` uses the major of
 *      engines.node (one Node for laptop, CI and server)
 *  20  no build-time downloads: no next/font/google, no Google Fonts host (a
 *      build that downloads fonts fails without network and leaks visitors)
 *  21  repo hygiene: .dockerignore keeps secrets and dumps out of the image;
 *      .gitattributes forces LF; every tracked path segment is a plain name
 *      or a Next.js route form; no tracked empty file except .gitkeep
 *  23  Compose: every long-running service has restart, healthcheck and a
 *      memory limit; ports bind to 127.0.0.1; no privileged mode, host
 *      network, extends, Docker socket or bind mount outside /opt/<LAB_KEY>/.
 *      A service with `profiles:` is a one-shot tool (the toolchain) and is
 *      exempt from restart, healthcheck and memory by design.
 */
import { codeLines } from "./driver.mjs";

// --- 12 ---------------------------------------------------------------------
export function imagePinFindings(ctx) {
  const out = [];
  const dockerfile = ctx.read("docker/Dockerfile");
  const stages = new Set(
    [...dockerfile.matchAll(/^FROM\s+\S+\s+AS\s+(\S+)/gim)].map((m) =>
      m[1].toLowerCase(),
    ),
  );
  for (const m of dockerfile.matchAll(/^FROM\s+(?:--platform=\S+\s+)?(\S+)/gim))
    if (!stages.has(m[1].toLowerCase()) && !m[1].includes("@sha256:"))
      out.push(
        `docker/Dockerfile: FROM ${m[1]} is not pinned by digest; append @sha256:<digest> (docker buildx imagetools inspect ${m[1]})`,
      );
  const files = [
    ...ctx.under("docker", /\.ya?ml$/),
    ...ctx.under(".github/workflows", /\.ya?ml$/),
  ];
  for (const rel of files)
    for (const { line, n } of codeLines(ctx.read(rel), "sh")) {
      const m = /^\s+-?\s*image:\s*["']?([^\s"']+)/.exec(line);
      if (!m) continue;
      const own =
        m[1].startsWith("${") ||
        (ctx.labKey && m[1].startsWith(`${ctx.labKey}-`)) ||
        m[1].startsWith(`${ctx.pkg.name}-`);
      if (!own && !m[1].includes("@sha256:"))
        out.push(
          `${rel}:${n}: image ${m[1]} is not pinned by digest; append @sha256:<digest>`,
        );
    }
  return out;
}

// --- 19 ---------------------------------------------------------------------
export function runtimePinFindings(ctx) {
  const engines = ctx.pkg.engines ?? {};
  const out = [];
  if (typeof engines.node !== "string" || !engines.node.trim())
    out.push(
      'package.json has no "engines.node" (e.g. ">=22 <23"): one Node major for laptop, CI and server',
    );
  if (typeof engines.npm !== "string" || !engines.npm.trim())
    out.push('package.json has no "engines.npm" (e.g. ">=10 <11")');
  const major = Number((String(engines.node ?? "").match(/\d+/) ?? [])[0]);
  if (!major) return out;
  ctx
    .read("docker/Dockerfile")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .forEach((line, i) => {
      const m = /^FROM\s+(?:--platform=\S+\s+)?node:([^\s@]+)/i.exec(line);
      if (!m) return;
      const v = Number((m[1].match(/^\d+/) ?? [])[0]);
      if (v !== major)
        out.push(
          `docker/Dockerfile:${i + 1}: FROM node:${m[1]} is not Node ${major} (package.json engines.node); use node:${major}-...`,
        );
    });
  for (const rel of ctx.under(".github/workflows", /\.ya?ml$/))
    for (const { line, n } of codeLines(ctx.read(rel), "sh"))
      for (const m of line.matchAll(/\bnode-version:\s*["']?([^\s,"'}]+)/g)) {
        const v = Number((m[1].match(/^\d+/) ?? [])[0]);
        if (v !== major)
          out.push(
            `${rel}:${n}: node-version ${m[1]} is not Node ${major} (package.json engines.node)`,
          );
      }
  return out;
}

// --- 20 ---------------------------------------------------------------------
export function buildDownloadFindings(ctx) {
  const files = ctx
    .under("src", /\.(ts|tsx|css|mjs|js)$/)
    .filter((rel) => !ctx.isGenerated(rel));
  const out = [];
  for (const rel of files)
    for (const { line, n } of codeLines(ctx.read(rel)))
      if (
        /next\/font\/google|fonts\.googleapis\.com|fonts\.gstatic\.com/.test(
          line,
        )
      )
        out.push(
          `${rel}:${n}: downloads fonts at build time (Google Fonts); bundle the font files with next/font/local (docs/FRAME.md 3a)`,
        );
  return out;
}

// --- 21 ---------------------------------------------------------------------
export const DOCKERIGNORE_REQUIRED = [
  ".env",
  ".env.*",
  "*.dump",
  "*.dump.age",
  "*.sql.gz",
  "backups",
  "seed-backup*",
];
const SEGMENT = /^[A-Za-z0-9._@+-]+$/;
const NEXT_SEGMENT =
  /^(\([A-Za-z0-9._-]+\)|\[[A-Za-z0-9_]+\]|\[\.\.\.[A-Za-z0-9_]+\]|\[\[\.\.\.[A-Za-z0-9_]+\]\]|(\((\.|\.\.|\.\.\.)\))+[A-Za-z0-9._-]+)$/;

export const plainSegment = (seg) =>
  SEGMENT.test(seg) || NEXT_SEGMENT.test(seg);

export function repoHygieneFindings(ctx) {
  const out = [];
  const entries = new Set(
    ctx
      .read(".dockerignore")
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#") && !l.startsWith("!"))
      .map((l) =>
        l
          .replace(/^\/+/, "")
          .replace(/^\*\*\//, "")
          .replace(/\/+$/, ""),
      ),
  );
  const missing = DOCKERIGNORE_REQUIRED.filter((e) => !entries.has(e));
  if (missing.length > 0)
    out.push(
      `.dockerignore lacks ${missing.join(", ")}; secrets, dumps and backups must never reach the image`,
    );
  const lf = ctx
    .read(".gitattributes")
    .split("\n")
    .some((l) => /^\s*(\*|\*\.sh)\s+.*\beol=lf\b/.test(l));
  if (!lf)
    out.push(
      '.gitattributes has no "* text=auto eol=lf" (or "*.sh text eol=lf"); a CRLF shell script fails on the server',
    );
  for (const rel of ctx.files) {
    const bad = rel.split("/").find((seg) => !plainSegment(seg));
    if (bad !== undefined)
      out.push(
        `${JSON.stringify(rel)}: the name ${JSON.stringify(bad)} is not a plain file name (letters, digits, . _ - @ +) or a Next.js route form; usually a shell mishap, remove it`,
      );
  }
  for (const rel of ctx.files) {
    if (rel.split("/").pop() === ".gitkeep") continue;
    const buf = ctx.readBuffer(rel);
    if (buf && buf.length === 0)
      out.push(
        `${rel} is empty; delete it or give it content (an empty frame file passes every existence test)`,
      );
  }
  return out;
}

// --- 23 ---------------------------------------------------------------------
const indentOf = (line) => line.match(/^ */)[0].length;

/** Services of one Compose file: `{ name, n, lines: [{ line, n }] }` (comments blanked). */
export function composeServices(text) {
  const lines = codeLines(text, "sh");
  const start = lines.findIndex(({ line }) => /^services:\s*$/.test(line));
  if (start === -1) return [];
  const services = [];
  let indent = null;
  for (let i = start + 1; i < lines.length; i += 1) {
    const { line } = lines[i];
    if (!line.trim()) continue;
    const ind = indentOf(line);
    if (ind === 0) break;
    if (indent === null) indent = ind;
    if (ind === indent) {
      const m = /^\s*([A-Za-z0-9._-]+):\s*$/.exec(line);
      if (m) services.push({ name: m[1], n: lines[i].n, lines: [] });
    } else if (services.length) services.at(-1).lines.push(lines[i]);
  }
  return services;
}

export function composeFindings(ctx) {
  const out = [];
  const merged = new Map();
  const labKey = ctx.labKey || ctx.pkg.name || "";
  for (const rel of ctx.under("docker", /\.ya?ml$/)) {
    for (const svc of composeServices(ctx.read(rel))) {
      const body = svc.lines.map((l) => l.line).join("\n");
      const entry = merged.get(svc.name) ?? { rel, n: svc.n, keys: new Set() };
      const keyIndent = svc.lines.length ? indentOf(svc.lines[0].line) : 0;
      for (const { line } of svc.lines) {
        const m = /^\s*([A-Za-z_]+):/.exec(line);
        if (m && indentOf(line) === keyIndent) entry.keys.add(m[1]);
      }
      if (/^\s+memory:/m.test(body) && /^\s+limits:/m.test(body))
        entry.keys.add("memory-limit");
      merged.set(svc.name, entry);
      let section = null;
      for (const { line, n } of svc.lines) {
        const key = /^\s*([A-Za-z_]+):/.exec(line);
        if (key && indentOf(line) === keyIndent) section = key[1];
        if (/^\s*privileged:\s*true\b/.test(line))
          out.push(`${rel}:${n}: service ${svc.name} runs privileged; never`);
        if (/^\s*network_mode:\s*["']?host\b/.test(line))
          out.push(
            `${rel}:${n}: service ${svc.name} uses the host network; never`,
          );
        if (key && key[1] === "extends" && indentOf(line) === keyIndent)
          out.push(
            `${rel}:${n}: service ${svc.name} uses extends; write the service out (the check reads one file per service)`,
          );
        if (/docker\.sock/.test(line))
          out.push(
            `${rel}:${n}: service ${svc.name} mounts the Docker socket; that is root on the host`,
          );
        if (section === "ports") {
          let items = [];
          const listItem = /^\s*-\s*(.+?)\s*$/.exec(line);
          const inline = /^\s*ports:\s*\[(.*)\]\s*$/.exec(line);
          if (listItem) items = [listItem[1].replace(/^["']|["']$/g, "")];
          else if (inline)
            items = [
              ...inline[1].matchAll(/"([^"]*)"|'([^']*)'|([^,\s]+)/g),
            ].map((m) => m[1] ?? m[2] ?? m[3]);
          for (const item of items.filter(
            (i) => /^\S+:/.test(i) || /^\d/.test(i),
          ))
            if (!item.startsWith("127.0.0.1:"))
              out.push(
                `${rel}:${n}: service ${svc.name} publishes ${item} on every interface; bind it to 127.0.0.1 (the tunnel is the way in)`,
              );
        }
        if (section === "volumes") {
          const m =
            /^\s*-\s*["']?(\/[^:"'\s]*)/.exec(line) ??
            /^\s*source:\s*["']?(\/[^"'\s]*)/.exec(line);
          if (
            m &&
            !(
              labKey &&
              (m[1] === `/opt/${labKey}` || m[1].startsWith(`/opt/${labKey}/`))
            )
          )
            out.push(
              `${rel}:${n}: service ${svc.name} mounts the host path ${m[1]}; only /opt/${labKey || "<lab>"}/ or a named volume`,
            );
        }
      }
    }
  }
  for (const [name, { rel, n, keys }] of merged) {
    if (keys.has("profiles")) continue;
    for (const [key, what] of [
      ["restart", "restart: unless-stopped"],
      ["healthcheck", "a healthcheck"],
    ])
      if (!keys.has(key))
        out.push(`${rel}:${n}: service ${name} has no ${what}`);
    if (!keys.has("mem_limit") && !keys.has("memory-limit"))
      out.push(
        `${rel}:${n}: service ${name} has no memory limit (mem_limit: or deploy.resources.limits.memory); one runaway container must not take the host down`,
      );
  }
  return out;
}
