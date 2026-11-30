/**
 * Block 10 of the frame check: the docs.
 *
 *  10   every doc in docs/ is generated or dated ("Checked on: YYYY-MM-DD");
 *       open items live in docs/OFFEN.md only; docs/HANDOVER.md has "## Not tested"
 *  10b  (release check, real Lab only) the handover's "## Not tested" section
 *       names at least one item ("- ...") and is not the template's text: an
 *       empty or copied section claims that everything was tested
 *  10c  no stale host text: the docs, README, CLAUDE.md, AGENTS.md,
 *       .env.example, ops/, docker/ and the rename script never send anybody
 *       to a server that is not a Lab host (exact phrases only, kept as
 *       digests; a single word alone passes)
 *  10d  a deliberate exclusion has a reason: "not built (yet)" or "backlog"
 *       is a gap, not a reason (docs/EXCLUSIONS.md)
 */
import { notTestedSection, sha256 } from "./frame-manifest.mjs";
import { skip } from "./driver.mjs";

export function datedDocsFindings(ctx) {
  const out = [];
  for (const rel of ctx.under("docs", /\.md$/)) {
    const text = ctx.read(rel);
    if (
      !/^Checked on: \d{4}-\d{2}-\d{2}\s*$/m.test(text) &&
      !text.includes("<!-- GENERATED")
    )
      out.push(
        `${rel} is neither generated nor has a "Checked on: YYYY-MM-DD" line; re-read it and date it`,
      );
    if (/^(todo|open|open-items|backlog)\b/i.test(rel.split("/").pop()))
      out.push(`${rel}: open items belong in docs/OFFEN.md only`);
  }
  if (
    ctx.exists("docs/HANDOVER.md") &&
    !/^## Not tested\s*$/m.test(ctx.read("docs/HANDOVER.md"))
  )
    out.push('docs/HANDOVER.md has no "## Not tested" section');
  return out;
}

export function releaseHandoverFindings(ctx, manifest) {
  if (ctx.isTemplate) skip("template repo");
  if (!ctx.release)
    skip("not a release check (run with --release, or GITHUB_BASE_REF=main)");
  const section = notTestedSection(ctx.read("docs/HANDOVER.md"));
  if (section === null)
    return ['docs/HANDOVER.md has no "## Not tested" section'];
  const out = [];
  if (!/^- \S/m.test(section))
    out.push(
      'docs/HANDOVER.md "## Not tested" lists nothing; name every flow nobody tested by hand ("- ..."), an empty section claims everything was tested',
    );
  if (
    manifest?.handoverNotTested &&
    sha256(section) === manifest.handoverNotTested
  )
    out.push(
      'docs/HANDOVER.md "## Not tested" is still the template\'s text; write what is not tested in THIS Lab',
    );
  return out;
}

/**
 * The stale phrases as sha256 digests of their normalised words (lower case,
 * single spaces), so this public check does not spell out an internal host
 * name. A line fails when a run of two or three of its words, or the words
 * inside a pair of brackets, has one of these digests.
 */
export const STALE_HOST_DIGESTS = [
  "8aae567761147a36b1f71efce91755a05bd471d8e6efd7f2b03f44432c50acb6",
  "32fafb4ed56f8a48ff82a4808346db7c6c584f7e287106750c98744ef6cac0c6",
  "1d7f876f416519246b0b552a8057189a4dfbca5cf53e0877856fd7038834cfdd",
];

/** The word runs of `line` (2 and 3 words, and bracketed text) that the digests are compared with. */
export function phraseCandidates(line) {
  const norm = (s) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9äöüß]+/g, " ")
      .trim();
  const words = norm(line).split(" ").filter(Boolean);
  const out = [];
  for (let size = 2; size <= 3; size += 1)
    for (let i = 0; i + size <= words.length; i += 1)
      out.push(words.slice(i, i + size).join(" "));
  for (const m of line.matchAll(/\(([^)]*)\)/g)) out.push(`(${norm(m[1])})`);
  return out;
}

export function staleHostFindings(ctx, digests = STALE_HOST_DIGESTS) {
  const known = new Set(digests);
  const files = ctx.files.filter(
    (rel) =>
      (rel.startsWith("docs/") && rel.endsWith(".md")) ||
      [
        "README.md",
        "CLAUDE.md",
        "AGENTS.md",
        ".env.example",
        "scripts/rename-lab.mjs",
      ].includes(rel) ||
      rel.startsWith("ops/") ||
      rel.startsWith("docker/"),
  );
  const out = [];
  for (const rel of files)
    ctx
      .read(rel)
      .replace(/\r\n/g, "\n")
      .split("\n")
      .forEach((line, i) => {
        if (phraseCandidates(line).some((p) => known.has(sha256(p))))
          out.push(
            `${rel}:${i + 1}: names a server that is not a Lab host; Labs run on the Beyondles Labs host (Docker Compose)`,
          );
      });
  return out;
}

export function exclusionReasonFindings(ctx) {
  const rel = "docs/EXCLUSIONS.md";
  if (!ctx.exists(rel)) return [];
  const out = [];
  ctx
    .read(rel)
    .replace(/\r\n/g, "\n")
    .split("\n")
    .forEach((line, i) => {
      if (/^\s*\|/.test(line) && /not built|backlog/i.test(line))
        out.push(
          `${rel}:${i + 1}: "not built" or "backlog" is not a reason for an exclusion; build the door, or give the lasting reason in the manifest and regenerate`,
        );
    });
  return out;
}
