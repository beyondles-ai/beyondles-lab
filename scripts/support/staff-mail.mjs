/**
 * Block 30 of the frame check: no staff mail, no own push (docs/FRAME.md 7b).
 *
 * Operations reach Beyondles through the platform's reporting desk, which the
 * frame calls for every job run. A Lab that mails a staff address, reads the
 * emergency address setting or pushes through its own channel (web-push,
 * ntfy) builds a second alarm path nobody watches and nobody can switch off.
 * src/lib/platform/ops.ts is the frame's emergency path (pinned by block 18)
 * and the only place allowed to name it.
 */
import { codeFilesIn, grepCode } from "./driver.mjs";
import { packageFiles } from "./providers.mjs";

/** Any address at Beyondles: a Lab never mails one directly. */
export const BEYONDLES_ADDRESS = /[A-Za-z0-9._%+-]+@beyondles\.ai\b/i;
/**
 * The frame's emergency path (src/lib/platform/ops.ts) and the support link
 * of the frame (src/lib/suite-url.ts, SUPPORT_MAILTO); both are pinned by
 * block 18.
 */
const EXEMPT = ["src/lib/platform/ops.ts", "src/lib/suite-url.ts"];

const RULES = [
  [
    BEYONDLES_ADDRESS,
    "names a Beyondles address (for the support link use SUPPORT_MAILTO from @/lib/suite-url)",
  ],
  [
    /\bOPS_ALERT_EMAIL\b/,
    "reads the emergency address setting OPS_ALERT_EMAIL",
  ],
  [/["'`]web-push["'`]/, "imports web-push"],
  [/\bntfy\b/i, "pushes through ntfy"],
];

export function staffMailFindings(ctx) {
  const out = [];
  for (const { rel, data } of packageFiles(ctx)) {
    const deps = { ...data?.dependencies, ...data?.devDependencies };
    if (deps["web-push"])
      out.push(
        `${rel}: depends on web-push; a Lab never pushes on its own, the platform's reporting desk alerts Beyondles`,
      );
  }
  const files = codeFilesIn(
    ctx,
    ["src", "mcp", "scripts"],
    /\.(ts|tsx|js|mjs|cjs|sh)$/,
  ).filter((rel) => !EXEMPT.includes(rel));
  for (const { rel, n } of grepCode(ctx, files, (l) =>
    RULES.some(([re]) => re.test(l)),
  )) {
    const line = ctx.read(rel).replace(/\r\n/g, "\n").split("\n")[n - 1];
    const what =
      RULES.find(([re]) => re.test(line))?.[1] ?? "alerts staff on its own";
    out.push(
      `${rel}:${n}: ${what}; operations go to the platform's reporting desk through the frame (runJob), never to staff directly`,
    );
  }
  return out;
}
