/**
 * Block 6 (the Suite address is never hard-coded for sign-in) and block 29
 * (no address derived from the request or pointing at the local machine) of
 * the frame check.
 *
 * Why 6: a Lab that asks the production Suite who somebody is, or falls back
 * to it when a setting is missing, signs staging people in against
 * production. The Suite address comes from NEXT_PUBLIC_PLATFORM_URL only;
 * `DEFAULT_SUITE_URL` in src/lib/suite-url.ts is the named constant of the
 * back-to-Suite links and is not matched.
 *
 * Why 29: the Host and X-Forwarded-* headers are set by whoever sends the
 * request. A callback, link or redirect built from them can point anywhere;
 * a localhost literal breaks the moment the code runs in a container. The
 * Lab's own address comes from NEXT_PUBLIC_APP_URL (publicBaseUrl). A call of
 * the Lab to itself inside its container uses selfBaseUrl() from
 * src/lib/self-address.ts, the one file that may hold a loopback literal;
 * every other rule still applies to it.
 */
import { codeFilesIn, grepCode, isTestFile } from "./driver.mjs";

const AUTH_ME = /beyondles\.ai\/api\/auth\/me/;
const AUTH_ME_CONCAT = /beyondles\.ai\/?["'`]\s*\+\s*["'`]\/api\/auth\/me/;
const PROD_FALLBACK =
  /(\?\?|\|\|)\s*["'`]https:\/\/(www\.)?beyondles\.ai\/?["'`]/;

export function suiteAddressFindings(ctx) {
  const files = codeFilesIn(
    ctx,
    ["src", "mcp", "scripts"],
    /\.(ts|tsx|js|mjs|cjs)$/,
  );
  return grepCode(
    ctx,
    files,
    (l) => AUTH_ME.test(l) || AUTH_ME_CONCAT.test(l) || PROD_FALLBACK.test(l),
  ).map(({ rel, n, line }) =>
    PROD_FALLBACK.test(line)
      ? `${rel}:${n}: falls back to the production Suite (${line}); without NEXT_PUBLIC_PLATFORM_URL answer with the configuration error, never with production`
      : `${rel}:${n}: hard-codes the Suite address for /api/auth/me; read NEXT_PUBLIC_PLATFORM_URL`,
  );
}

/** The one file allowed a loopback literal (and nothing else of block 29). */
export const SELF_ADDRESS_FILE = "src/lib/self-address.ts";
export const REQUEST_ADDRESS_EXCEPTIONS = [];
const LOOPBACK_RULE = 3;

const RULES = [
  [
    /\.nextUrl\??\.origin\b/,
    "builds an address from the request (nextUrl.origin)",
  ],
  // Only the request's own URL: `new URL(configured).origin` or the origin of
  // a stored outside address is not derived from the request.
  [
    /\bnew URL\(\s*(request|req)\.url\s*\)\.origin\b/,
    "builds an address from the request (new URL(request.url).origin)",
  ],
  // Only a headers object (`headers().get`, `request.headers.get`, a variable
  // named like headers): `searchParams.get("host")` is a form field.
  [
    /(?:\bheaders\(\)|\b\w*[hH]eaders|\bhead|\bh)\s*\.get\(\s*["'](host|x-forwarded-host|x-forwarded-proto)["']\s*\)/i,
    "reads the Host or X-Forwarded-* header",
  ],
  [
    /["'`]http:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0)\b/,
    "a localhost address in code",
  ],
];

/**
 * Dev #496 item 11: src/lib/request-host.ts is the one file that may read
 * the plain Host header (never X-Forwarded-*), to recognise a verified
 * customer domain. Every other rule still applies to it.
 */
export const HOST_READER = "src/lib/request-host.ts";
const PLAIN_HOST_READ = /\.get\(\s*["']host["']\s*\)/i;

export function requestAddressFindings(ctx) {
  const files = codeFilesIn(ctx, ["src"], /\.(ts|tsx|js|mjs)$/).filter(
    (rel) => !REQUEST_ADDRESS_EXCEPTIONS.includes(rel) && !isTestFile(rel),
  );
  const out = [];
  for (const { rel, n, line } of grepCode(ctx, files, (l) =>
    RULES.some(([re]) => re.test(l)),
  )) {
    const hits = RULES.filter(([re]) => re.test(line));
    if (rel === SELF_ADDRESS_FILE && hits.length === 1 && hits[0] === RULES[LOOPBACK_RULE]) continue;
    const what = hits[0][1];
    if (rel === HOST_READER && PLAIN_HOST_READ.test(line) && RULES.filter(([re]) => re.test(line)).length === 1 && !/x-forwarded/i.test(line)) continue;
    out.push(
      `${rel}:${n}: ${what}; take the Lab's own address from NEXT_PUBLIC_APP_URL (publicBaseUrl), a self-call from selfBaseUrl() in src/lib/self-address.ts (and the Suite's from NEXT_PUBLIC_PLATFORM_URL); for a same-origin check compare the Origin header with new URL(process.env.NEXT_PUBLIC_APP_URL).host`,
    );
  }
  return out;
}
