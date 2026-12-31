/**
 * The pin of the shared module `doors` (beyondles-shared): block 5d of
 * `scripts/check-frame.mjs` (profile lab: the Lab copy in src/lib/doors) and
 * the core profile (scripts/support/core-profile.mjs: the copy a core product
 * declares in its doors.config.json).
 *
 * The pin follows the version the product DECLARES (`<dest>/.shared-version`).
 * scripts/support/doors-pins.json holds digest SETS with version ranges
 * (`{ from, to, ts, "ts+.js", cjs }`, `to: null` = open-ended), generated
 * from the shared release tags by scripts/support/doors-pins-generate.mjs.
 * doors changes only now and then, so a later shared release that leaves
 * doors alone falls into the open set and passes with no frame update. A
 * release that changes doors fails until the template ships the new set:
 * that is a frame update (copy the template's doors-pins.json byte for byte),
 * never an edit in a Lab.
 *
 * sha256 over the file text with line endings normalised to LF. A flavour is
 * what the sync writes for one way of declaring the module in
 * .beyondles-shared.json:
 *
 *   ts      TypeScript source, no import suffix (Labs, Beyondles Suite)
 *   ts+.js  TypeScript source, "importSuffix": ".js" (Beyondles HorAIzon api)
 *   cjs     "variant": "cjs", CommonJS with type declarations (The Brain api)
 *
 * A set may carry `commit`: it was made from that commit of beyondles-shared
 * because the release tag of its version does not exist yet. Until the table is
 * generated again from the tag, CI may run the shared check at exactly that
 * commit (`sharedCheckProblem`, block 5e and block 3 of the core profile).
 *
 * The pin is the check that always runs, also where the shared check action
 * cannot (a public repo, a Lab outside the organisation).
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export const FLAVOURS = ["ts", "ts+.js", "cjs"];

/** "1.9.2" -> [1, 9, 2]; anything else -> null. */
export function parseVersion(value) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(value ?? ""));
  return m ? m.slice(1).map(Number) : null;
}

/** Negative, zero or positive, like a sort comparator. Both must parse. */
export function compareVersions(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  for (let i = 0; i < 3; i += 1) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

let cached;
/** The committed pin table next to this module (never from the checked product). */
export function loadDoorsPins() {
  if (!cached)
    cached = JSON.parse(
      readFileSync(new URL("./doors-pins.json", import.meta.url), "utf8"),
    );
  return cached;
}

/** The set whose range holds `version`, or null. */
export function pinSetFor(pins, version) {
  if (!parseVersion(version)) return null;
  return (
    pins.sets.find(
      (s) =>
        compareVersions(s.from, version) <= 0 &&
        (s.to === null || compareVersions(version, s.to) <= 0),
    ) ?? null
  );
}

/** The oldest version of the newest (open) set: "doors as of <x>". */
export function newestDoorsVersion(pins = loadDoorsPins()) {
  return pins.sets.at(-1).from;
}

/** Every version this table knows, as text for messages. */
const rangeText = (set) =>
  set.to === null
    ? `${set.from} or later`
    : set.from === set.to
      ? set.from
      : `${set.from} to ${set.to}`;

const digestOf = (text) =>
  createHash("sha256")
    .update(text.replace(/\r\n/g, "\n"), "utf8")
    .digest("hex");

/**
 * Block 5d: the generated copy of `doors` in `dir` (relative to the product
 * root) is byte for byte the set of its declared version, in `flavour`.
 * `io` reads the product: `read(rel)` returns the text, `exists(rel)` and
 * `list(rel)` (every file below a folder, as paths relative to the product
 * root, with "/"). `options.pins` replaces the committed table (tests).
 * Returns the findings, one sentence each.
 */
export function doorsPinFindings(io, dir, flavour, options = {}) {
  const pins = options.pins ?? loadDoorsPins();
  if (!FLAVOURS.includes(flavour))
    return [
      `doors flavour ${JSON.stringify(flavour)} has no pin (known: ${FLAVOURS.join(", ")})`,
    ];
  if (!io.exists(dir)) return [`${dir} (the copy of doors) is missing`];
  const versionFile = `${dir}/.shared-version`;
  const version = io.exists(versionFile) ? io.read(versionFile).trim() : "";
  if (!parseVersion(version))
    return [
      `${versionFile} says ${JSON.stringify(version)}, not a version like 1.14.0: sync doors from beyondles-shared (sync/sync.mjs), never write the file by hand`,
    ];
  const set = pinSetFor(pins, version);
  if (!set) {
    const oldest = pins.sets[0].from;
    return compareVersions(version, oldest) < 0
      ? [
          `${versionFile}: doors ${version} is older than every version this frame check knows (${oldest} or later): sync a newer beyondles-shared release`,
        ]
      : [
          `${versionFile}: doors ${version} is in no range of scripts/support/doors-pins.json: take the template's file, never edit it`,
        ];
  }
  const files = set[flavour] ?? {};
  const label = `doors ${rangeText(set)}`;
  const hint =
    set.to === null
      ? ` (doors changed after ${set.from}: if your copy is a newer release, take the template's scripts/support/doors-pins.json, never edit it)`
      : "";
  const out = [];
  const seen = new Set();
  for (const file of io.list(dir)) {
    const name = file.slice(dir.length + 1);
    if (name === ".shared-version") continue;
    seen.add(name);
    const expected = Object.hasOwn(files, name) ? files[name] : undefined;
    const digest = digestOf(io.read(file));
    if (expected === undefined)
      out.push(
        `${file} is not part of ${label} (sha256 ${digest}): remove it; generated code is never extended by hand`,
      );
    else if (digest !== expected)
      out.push(
        `${file} differs from ${label} (sha256 ${digest}, expected ${expected}): sync doors again from beyondles-shared ${version}; a change belongs in beyondles-shared${hint}`,
      );
  }
  for (const name of Object.keys(files))
    if (!seen.has(name))
      out.push(
        `${dir}/${name} of ${label} is missing: sync doors again from beyondles-shared ${version}`,
      );
  return out;
}

/** The full commit the digests of `version` were made from while it has no release tag, or null. */
export function unreleasedCommit(pins, version) {
  const set = pinSetFor(pins, version);
  return set !== null &&
    set.from === version &&
    /^[0-9a-f]{40}$/.test(String(set.commit ?? ""))
    ? set.commit
    : null;
}

/**
 * What a workflow must name instead of `ref`, or null when `ref` is right: the
 * tag of the declared version, or the one commit of `unreleasedCommit`.
 */
export function sharedCheckProblem(pins, version, ref) {
  const commit = unreleasedCommit(pins, version);
  if (ref === `v${version}` || (commit !== null && ref === commit)) return null;
  return commit === null
    ? `use check@v${version}`
    : `use check@v${version} (until that tag exists: check@${commit})`;
}

/**
 * Block 5e: one shared version everywhere. `manifest` is the parsed
 * `.beyondles-shared.json`; `read`/`exists` read the product; `workflows` is
 * `[{ rel, text }]` of `.github/workflows/*.yml`.
 */
export function sharedVersionFindings({
  manifest,
  read,
  exists,
  workflows,
  pins = loadDoorsPins(),
}) {
  if (!manifest) return [".beyondles-shared.json is missing or not valid JSON"];
  const v0 = manifest.version;
  if (!parseVersion(v0))
    return [
      `.beyondles-shared.json "version" is ${JSON.stringify(v0 ?? null)}, not a version like 1.14.0`,
    ];
  const out = [];
  for (const m of manifest.modules ?? []) {
    if (typeof m?.dest !== "string") continue;
    const rel = `${m.dest.replace(/\/+$/, "")}/.shared-version`;
    const got = exists(rel) ? read(rel).trim() : null;
    if (got === null)
      out.push(
        `${rel} is missing: sync beyondles-shared ${v0} (sync/sync.mjs --target <this repo>)`,
      );
    else if (got !== v0)
      out.push(
        `${rel} says ${got}, .beyondles-shared.json says ${v0}: every module comes from ONE shared release; sync again`,
      );
  }
  for (const { rel, text } of workflows) {
    text.split("\n").forEach((line, i) => {
      if (/^\s*#/.test(line)) return;
      for (const m of line.matchAll(
        /beyondles-ai\/beyondles-shared\/check@([^\s"'#]+)/g,
      )) {
        const problem = sharedCheckProblem(pins, v0, m[1]);
        if (problem !== null)
          out.push(
            `${rel}:${i + 1}: runs beyondles-shared/check@${m[1]}, .beyondles-shared.json says ${v0}: ${problem}`,
          );
      }
    });
  }
  return out;
}
