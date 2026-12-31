#!/usr/bin/env node
/**
 * Maintainer tool, never run in CI: writes scripts/support/doors-pins.json,
 * the digest sets of the shared module `doors` that block 5d of the frame
 * check accepts.
 *
 *   node scripts/support/doors-pins-generate.mjs --shared <beyondles-shared checkout> [--unreleased <commit>] [--out <file>]
 *
 * It reads every release tag of beyondles-shared (`v<major>.<minor>.<patch>`)
 * that has `doors/src`, straight from git (`git ls-tree`, `git show`), so the
 * checkout's work tree and branch do not matter and nothing is written there.
 * Per tag and flavour it computes what that tag's own sync writes, with that
 * tag's own `check/lib.mjs` (`moduleFiles` and `copiedContent`):
 *
 *   ts      TypeScript source, no import suffix (Labs, Beyondles Suite)
 *   ts+.js  TypeScript source with "importSuffix": ".js"
 *   cjs     "variant": "cjs"
 *
 * Consecutive tags with identical digests in all three flavours become one
 * set `{ from, to, ts, "ts+.js", cjs }`; the newest set has `to: null`
 * (open-ended: a later release that does not change doors passes unchanged).
 *
 * `--unreleased <commit>` adds one more set for a reviewed commit whose VERSION
 * has no tag yet. The set names the full commit, so that CI can run the shared
 * check there. Generate again without the switch as soon as the tag exists.
 *
 * Review the diff of the JSON like code: a changed digest is a changed door.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { isMainModule } from "./driver.mjs";

import { compareVersions, parseVersion } from "./doors-pin.mjs";

function git(shared, args, encoding = "utf8") {
  const r = spawnSync("git", ["-C", shared, ...args], {
    encoding,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0)
    throw new Error(
      `git ${args.join(" ")} failed: ${String(r.stderr ?? "").trim()}`,
    );
  return r.stdout;
}

const has = (shared, spec) =>
  spawnSync("git", ["-C", shared, "rev-parse", "--verify", "-q", spec], {
    encoding: "utf8",
  }).status === 0;

/** Writes the tree paths `prefixes` of `tag` into `dir`, binary-safe. */
function extract(shared, tag, prefixes, dir) {
  const names = git(shared, [
    "ls-tree",
    "-r",
    "--name-only",
    tag,
    "--",
    ...prefixes,
  ])
    .split("\n")
    .filter(Boolean);
  for (const name of names) {
    const full = path.join(dir, ...name.split("/"));
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, git(shared, ["show", `${tag}:${name}`], "buffer"));
  }
}

const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");

async function digestsOf(shared, tag) {
  const dir = mkdtempSync(path.join(tmpdir(), "doors-pins-"));
  try {
    extract(shared, tag, ["doors", "check"], dir);
    // The tag's own rules decide what its sync writes (plain Node, no dependencies).
    const lib = await import(
      `${pathToFileURL(path.join(dir, "check", "lib.mjs")).href}?tag=${encodeURIComponent(tag)}`
    );
    const flavour = (module) => {
      const out = {};
      for (const [name, file] of [...lib.moduleFiles(dir, module)].sort(
        ([a], [b]) => (a < b ? -1 : 1),
      ))
        out[name] = sha256(lib.copiedContent(module, name, file));
      return out;
    };
    return {
      ts: flavour({ name: "doors" }),
      "ts+.js": flavour({ name: "doors", importSuffix: ".js" }),
      cjs: has(shared, `${tag}:doors/cjs`)
        ? flavour({ name: "doors", variant: "cjs" })
        : {},
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function generateDoorsPins(shared, unreleased) {
  const tags = git(shared, ["tag", "--list", "v*"])
    .split("\n")
    .map((t) => t.trim())
    .filter((t) => parseVersion(t.slice(1)))
    .sort((a, b) => compareVersions(a.slice(1), b.slice(1)));
  const sets = [];
  for (const tag of tags) {
    if (!has(shared, `${tag}:doors/src`)) continue;
    const digests = await digestsOf(shared, tag);
    const last = sets.at(-1);
    const same =
      last &&
      ["ts", "ts+.js", "cjs"].every(
        (f) => JSON.stringify(last[f]) === JSON.stringify(digests[f]),
      );
    if (same) last.to = tag.slice(1);
    else sets.push({ from: tag.slice(1), to: tag.slice(1), ...digests });
  }
  if (sets.length === 0)
    throw new Error("no tag of this checkout has doors/src");
  if (unreleased !== undefined) {
    const commit = git(shared, [
      "rev-parse",
      "--verify",
      `${unreleased}^{commit}`,
    ]).trim();
    const version = git(shared, ["show", `${commit}:VERSION`]).trim();
    if (compareVersions(version, sets.at(-1).to) <= 0)
      throw new Error(
        `${commit} says version ${version}, which is released already: generate without --unreleased`,
      );
    sets.push({
      from: version,
      to: version,
      commit,
      source: `beyondles-shared commit ${commit.slice(0, 7)}, not yet the release tag v${version}: generate again from the tag`,
      ...(await digestsOf(shared, commit)),
    });
  }
  sets.at(-1).to = null;
  return {
    about:
      "Digest sets of the shared module doors per version range (block 5d). Generated by scripts/support/doors-pins-generate.mjs; never edit by hand, take the template's file.",
    sets,
  };
}

if (isMainModule(import.meta.url)) {
  const argv = process.argv.slice(2);
  const value = (flag) => {
    const i = argv.indexOf(flag);
    return i === -1 ? undefined : argv[i + 1];
  };
  const shared = value("--shared");
  if (!shared) {
    console.error(
      "usage: node scripts/support/doors-pins-generate.mjs --shared <beyondles-shared checkout> [--unreleased <commit>] [--out <file>]",
    );
    process.exit(2);
  }
  const out =
    value("--out") ??
    fileURLToPath(new URL("./doors-pins.json", import.meta.url));
  const pins = await generateDoorsPins(
    path.resolve(shared),
    value("--unreleased"),
  );
  writeFileSync(out, JSON.stringify(pins, null, 2) + "\n");
  console.log(
    `wrote ${out}: ${pins.sets.map((s) => `${s.from}..${s.to ?? "open"} (${Object.keys(s.ts).length} files)`).join(", ")}`,
  );
}
