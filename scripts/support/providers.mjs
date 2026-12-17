/**
 * Block 4 (no provider, mail or connection SDK, no provider key, no provider
 * host) and block 28 (no own login, the Suite's session cookies only under
 * the names of this environment) of the frame check.
 *
 * AI and mail go through the platform door, connections to a person's
 * accounts live in the Beyondles Suite only, and people sign in through the
 * Suite. A Lab that carries its own SDK, key, host call or login page leaves
 * the frame, whatever it is used for.
 */
import {
  AI_PROVIDER_ENV,
  AI_PROVIDER_HOST,
  AI_PROVIDER_SDKS,
  MAIL_ENV,
  MAIL_SDKS,
  RETIRED_ENV,
  retiredGraceFiles,
} from "./frame-rules.mjs";
import {
  codeFilesIn,
  codeLines,
  grepCode,
  isBinary,
  isFrameCheck,
  isTestFile,
  kindOf,
} from "./driver.mjs";

/** Connections to a person's Google or Microsoft account: the Suite's job, never a Lab's. */
export const CONNECTION_SDKS = [
  "googleapis",
  "@azure/msal-node",
  "@azure/msal-browser",
  "@azure/msal-react",
  "@microsoft/microsoft-graph-client",
];

/**
 * The Suite's session cookies by a literal name (docs/FRAME.md 2): a quoted
 * `platform-auth-token`, `platform-refresh-token` or `platform-session-hint`
 * (with or without a suffix), or a cookie header or name built in a template
 * string. The names depend on the environment; the Lab reads them through
 * `src/lib/session-cookies.ts`, or a staging Lab reads the production cookie.
 */
export const SESSION_COOKIE_LITERAL =
  /(['"`])platform-(?:auth-token|refresh-token|session-hint)(?:-[a-z0-9]+)?\1|platform-(?:auth-token|refresh-token|session-hint)(?:-[a-z0-9]+)?[=-]\$\{/;

/** The one file that turns the environment's suffix into the cookie names. */
export const SESSION_COOKIE_HELPER = "src/lib/session-cookies.ts";

/** Own sign-in: the Suite signs people in. */
export const LOGIN_PACKAGES = [
  "next-auth",
  "@auth/core",
  "bcrypt",
  "bcryptjs",
  "argon2",
  "passport-local",
];
export const LOGIN_SEGMENTS = [
  "login",
  "signin",
  "sign-in",
  "register",
  "registration",
  "signup",
  "sign-up",
  "forgot-password",
  "reset-password",
];

const MAIL_HOST = /\bapi\.resend\.com\b/;
const forbiddenEnv = (text) =>
  AI_PROVIDER_ENV.test(text) || MAIL_ENV.test(text) || RETIRED_ENV.test(text);

/** Every tracked package.json with its parsed content (unparsable ones are null). */
export function packageFiles(ctx) {
  return ctx.files
    .filter((rel) => rel === "package.json" || rel.endsWith("/package.json"))
    .filter((rel) => !rel.split("/").includes("node_modules"))
    .map((rel) => ({ rel, data: ctx.tryJson(rel) }));
}

const depsOf = (data) => ({
  ...data?.dependencies,
  ...data?.devDependencies,
  ...data?.optionalDependencies,
  ...data?.peerDependencies,
});

export function providerFindings(ctx, { today = new Date() } = {}) {
  const out = [];
  for (const { rel, data } of packageFiles(ctx)) {
    if (!data) {
      out.push(`${rel} is not valid JSON`);
      continue;
    }
    const deps = depsOf(data);
    for (const sdk of [...AI_PROVIDER_SDKS, ...MAIL_SDKS])
      if (deps[sdk])
        out.push(
          `${rel}: provider or mail SDK "${sdk}"; AI and mail go through the platform door (src/lib/platform/llm.ts, mail.ts)`,
        );
    for (const sdk of CONNECTION_SDKS)
      if (deps[sdk])
        out.push(
          `${rel}: connection SDK "${sdk}"; connections to a person's accounts live in the Beyondles Suite only, never in a Lab`,
        );
  }
  const root = ctx.pkg;
  if (root.scripts?.start && /\bnext start\b/.test(root.scripts.start))
    out.push(
      'package.json: "start" uses `next start`; standalone output needs scripts/start.mjs',
    );

  // Provider keys, mail settings and retired names in code, scripts, Compose, CI and .env.example.
  const sources = ["src", "docker", "ops", "scripts", "mcp", ".github"]
    .flatMap((d) => ctx.under(d))
    .concat(ctx.files.includes(".env.example") ? [".env.example"] : [])
    .filter((rel) => !isFrameCheck(rel) && !isBinary(rel));
  const grace = retiredGraceFiles(
    sources.map((rel) => ({ rel, code: codeLines(ctx.read(rel), kindOf(rel)).map((l) => l.line).join("\n") })),
    today,
  );
  for (const rel of sources) {
    const text = ctx.read(rel);
    const kind = kindOf(rel);
    const inGrace = (line) => grace.has(rel) && !AI_PROVIDER_ENV.test(line) && !MAIL_ENV.test(line);
    const hit = codeLines(text, kind).find(({ line }) => forbiddenEnv(line) && !inGrace(line));
    if (hit)
      out.push(
        `${rel}:${hit.n}: uses a forbidden variable (${hit.line.trim()}); provider keys and mail settings live on the platform only`,
      );
    // A commented ASSIGNMENT is a use waiting to be switched on; prose that names a variable is not.
    text
      .replace(/\r\n/g, "\n")
      .split("\n")
      .forEach((line, i) => {
        const m = /^\s*#\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/.exec(line);
        if (m && forbiddenEnv(m[1]))
          out.push(
            `${rel}:${i + 1}: commented-out assignment of ${m[1]}; delete the line, a Lab never holds that setting`,
          );
      });
  }

  // Provider and mail hosts.
  for (const { rel, n, line } of grepCode(
    ctx,
    codeFilesIn(ctx, ["src", "mcp", "scripts", "ops", "docker"]),
    (l) => AI_PROVIDER_HOST.test(l) || MAIL_HOST.test(l),
  ))
    out.push(
      `${rel}:${n}: calls a provider host directly (${line}); use the platform door`,
    );

  // Compose never passes the platform's signing secret, in either syntax.
  for (const rel of ctx.under("docker", /\.ya?ml$/)) {
    for (const { line, n } of codeLines(ctx.read(rel), "sh"))
      for (const name of ["JWT_SECRET", "ALLOW_LOCAL_JWT"])
        if (
          new RegExp(`^\\s+${name}:`).test(line) ||
          new RegExp(`^\\s*-\\s*["']?${name}=`).test(line)
        )
          out.push(
            `${rel}:${n}: passes ${name} to the container; sign-in asks the Suite, a server never holds the signing secret`,
          );
  }

  // Docs never show a value for a forbidden variable (a copied line ends up in a real .env).
  for (const rel of ctx.files.filter(
    (f) => (f.startsWith("docs/") && f.endsWith(".md")) || f === "README.md",
  )) {
    ctx
      .read(rel)
      .replace(/\r\n/g, "\n")
      .split("\n")
      .forEach((line, i) => {
        const m = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)=\S/.exec(line);
        if (m && forbiddenEnv(m[1]))
          out.push(
            `${rel}:${i + 1}: shows a value for ${m[1]}; docs name provider settings only to forbid them`,
          );
      });
  }
  return out;
}

export function ownLoginFindings(ctx) {
  const out = [];
  const reported = new Set();
  for (const rel of ctx.under("src/app")) {
    const parts = rel.split("/").slice(2, -1);
    parts.forEach((seg, i) => {
      if (!LOGIN_SEGMENTS.includes(seg.toLowerCase())) return;
      // `oauth/register` is OAuth client registration for agents (RFC 7591), not a person's sign-in.
      if (
        parts
          .slice(0, i)
          .some((p) => ["oauth", ".well-known"].includes(p.toLowerCase()))
      )
        return;
      const route = `src/app/${parts.slice(0, i + 1).join("/")}`;
      if (reported.has(route)) return;
      reported.add(route);
      out.push(
        `${route}: an own sign-in or registration route; people sign in through the Beyondles Suite (src/lib/auth.ts), delete the route`,
      );
    });
  }
  for (const { rel, data } of packageFiles(ctx)) {
    const deps = depsOf(data);
    for (const name of LOGIN_PACKAGES)
      if (deps[name])
        out.push(
          `${rel}: "${name}" is an own sign-in or password library; the Suite signs people in`,
        );
  }
  for (const { rel, n } of grepCode(
    ctx,
    codeFilesIn(ctx, ["src"], /\.(ts|tsx|js|mjs)$/),
    (l) => /\bCredentialsProvider\b/.test(l),
  ))
    out.push(
      `${rel}:${n}: CredentialsProvider is an own login; the Suite signs people in`,
    );
  const envFiles = codeFilesIn(ctx, [
    "src",
    "scripts",
    "docker",
    "ops",
    "mcp",
  ]).concat(ctx.files.includes(".env.example") ? [".env.example"] : []);
  for (const { rel, n, line } of grepCode(ctx, envFiles, (l) =>
    /\bALLOW_LOCAL_[A-Z_]*LOGIN\b/.test(l),
  ))
    out.push(
      `${rel}:${n}: a switch for a local login (${line}); local development signs in with scripts/dev-login.mjs only`,
    );
  const helper = ctx.exists(SESSION_COOKIE_HELPER)
    ? `platformCookieName() or sessionCookies() from ${SESSION_COOKIE_HELPER}`
    : `the template's ${SESSION_COOKIE_HELPER} (missing here) and its platformCookieName() or sessionCookies()`;
  for (const { rel, n } of grepCode(
    ctx,
    codeFilesIn(ctx, ["src"], /\.(ts|tsx|js|mjs)$/).filter(
      (rel) => rel !== SESSION_COOKIE_HELPER && !isTestFile(rel),
    ),
    (l) => SESSION_COOKIE_LITERAL.test(l),
  ))
    out.push(
      `${rel}:${n}: names a session cookie of the Suite by hand; its name depends on the environment (a staging Lab would read the production cookie). Use ${helper}`,
    );
  return out;
}
