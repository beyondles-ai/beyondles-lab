import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { deletesRows, MEMORY_KINDS, memoryDoorFindings, neverWroteNotes, objectEntries } from "../../scripts/support/memory-door.mjs";
import { FUNCTIONS, type MemoryDoor } from "@/server/functions.manifest";

/**
 * Block 14 of `npm run check:frame` (scripts/support/memory-door.mjs): the
 * real repo passes, and each way a Lab can leave the memory door fails with
 * a message that names the rule. The rule reads files only; here it reads
 * the real repo with single files replaced.
 */

const root = path.resolve(__dirname, "..", "..");
const real = {
  read: (rel: string) => readFileSync(path.join(root, rel), "utf8"),
  exists: (rel: string) => existsSync(path.join(root, rel)),
};

/** The real repo with some files replaced (`null` = the file is missing). */
function repoWith(overrides: Record<string, string | null>) {
  return {
    read: (rel: string) => {
      const over = overrides[rel];
      if (over === null) throw new Error(`ENOENT ${rel}`);
      return over ?? real.read(rel);
    },
    exists: (rel: string) => (rel in overrides ? overrides[rel] !== null : real.exists(rel)),
  };
}

const MANIFEST = "src/server/functions.manifest.ts";
const manifest = real.read(MANIFEST);
const REGISTRY = "src/lib/access/registry.ts";
const HOOKS = "src/lib/access/hooks.ts";
/** A service that deletes rows itself, past the access lists. */
const OWN_DELETE = `import { forgetDeletedObjects } from "@/lib/platform/memory";
export async function drop(id: string) {
  await db.note.deleteMany({ where: { id } });
  await forgetDeletedObjects("org", [id]);
}
`;

/** The manifest with `listNotes` declaring a write instead of the exclusion. */
const listNotesWrites = manifest.replace(
  /(listNotes: \{[\s\S]*?)memory: NOTES_ARE_RAW_MATERIAL,/,
  '$1memory: { writes: ["decision"], reads: true },',
);

describe("memory door rule (check:frame block 14)", () => {
  it("passes on this repo", () => {
    expect(memoryDoorFindings(real)).toEqual([]);
  });

  it("fails a Lab without the Brain client, even one that writes nothing", () => {
    const shared = JSON.parse(real.read(".beyondles-shared.json")) as { modules: { name: string }[] };
    shared.modules = shared.modules.filter((m) => m.name !== "brain-client");
    const findings = memoryDoorFindings(
      repoWith({
        ".beyondles-shared.json": JSON.stringify(shared),
        "src/lib/brain-client/index.ts": null,
        "src/lib/brain-client/client.ts": null,
        "src/lib/brain-client/.shared-version": null,
      }),
    );
    expect(findings.join("\n")).toMatch(/no module \{ "name": "brain-client"/);
    expect(findings.join("\n")).toMatch(/missing src\/lib\/brain-client\/index\.ts/);
  });

  it("fails a Lab without its memory wrapper, or with one that does not use the shared client", () => {
    expect(memoryDoorFindings(repoWith({ "src/lib/platform/memory.ts": null })).join("\n")).toMatch(
      /missing src\/lib\/platform\/memory\.ts/,
    );
    expect(
      memoryDoorFindings(repoWith({ "src/lib/platform/memory.ts": "export const brain = () => fetch('https://x');\n" })).join("\n"),
    ).toMatch(/createBrainClient/);
  });

  it("fails a function that declares no memory door", () => {
    const without = manifest.replace(/(getNote: \{[\s\S]*?)\n\s+memory: NOTES_ARE_RAW_MATERIAL,/, "$1");
    expect(without).not.toBe(manifest);
    expect(memoryDoorFindings(repoWith({ [MANIFEST]: without }))).toEqual([
      `${MANIFEST}: getNote declares no memory door (memory: { writes, reads } or { excluded: "<reason>" })`,
    ]);
  });

  it("fails an unknown kind, a missing reads and an exclusion without a reason", () => {
    const badKind = manifest.replace(/(getNote: \{[\s\S]*?)memory: NOTES_ARE_RAW_MATERIAL,/, '$1memory: { writes: ["summary"], reads: false },');
    expect(memoryDoorFindings(repoWith({ [MANIFEST]: badKind })).join("\n")).toMatch(/getNote\.memory writes unknown kinds summary/);
    const noReads = manifest.replace(/(getNote: \{[\s\S]*?)memory: NOTES_ARE_RAW_MATERIAL,/, '$1memory: { writes: ["fact"] },');
    expect(memoryDoorFindings(repoWith({ [MANIFEST]: noReads })).join("\n")).toMatch(/getNote\.memory needs writes/);
    const noReason = manifest.replace(/(getNote: \{[\s\S]*?)memory: NOTES_ARE_RAW_MATERIAL,/, '$1memory: { excluded: "" },');
    expect(memoryDoorFindings(repoWith({ [MANIFEST]: noReason })).join("\n")).toMatch(/getNote\.memory excludes without a written reason/);
  });

  it("accepts a writing function while every delete path forgets", () => {
    expect(listNotesWrites).not.toBe(manifest);
    expect(memoryDoorFindings(repoWith({ [MANIFEST]: listNotesWrites }))).toEqual([]);
  });

  it("fails a writing Lab whose delete paths do not forget", () => {
    const stripForget = (text: string) => text.replace(/\b(forgetMemoryMany|forgetMemory|forgetDeletedObjects)\s*\(/g, "noop(");
    const findings = memoryDoorFindings(
      repoWith({
        [MANIFEST]: listNotesWrites,
        "src/server/services/platform-delete.ts": stripForget(real.read("src/server/services/platform-delete.ts")),
        "src/server/services/platform-delete-member.ts": stripForget(real.read("src/server/services/platform-delete-member.ts")),
        "src/server/services/notes.ts": stripForget(OWN_DELETE),
      }),
    );
    expect(findings).toEqual([
      "src/server/services/platform-delete.ts deletes without forgetting in The Brain (call forgetMemory/forgetMemoryMany from src/lib/platform/memory.ts)",
      "src/server/services/platform-delete-member.ts deletes without forgetting in The Brain (call forgetMemory/forgetMemoryMany from src/lib/platform/memory.ts)",
      "src/server/services/notes.ts writes to The Brain and deletes rows, but never forgets (call forgetDeletedObjects after the delete)",
    ]);
  });

  it("does not count a forget that only sits in a comment", () => {
    const commented = OWN_DELETE.replace(/await forgetDeletedObjects\(/g, "// forgetDeletedObjects(\n  void (");
    const findings = memoryDoorFindings(repoWith({ [MANIFEST]: listNotesWrites, "src/server/services/notes.ts": commented }));
    expect(findings.join("\n")).toMatch(/notes\.ts writes to The Brain and deletes rows, but never forgets/);
  });

  it("fails a writing Lab whose things leave the lists without a forget", () => {
    const writing = { [MANIFEST]: listNotesWrites };
    const wanted = /src\/lib\/access\/registry\.ts: .*forget/;
    const noCall = real.read(HOOKS).replace(/brainHooks\(/g, "noop(");
    expect(noCall).not.toBe(real.read(HOOKS));
    expect(memoryDoorFindings(repoWith({ ...writing, [HOOKS]: noCall })).join("\n")).toMatch(wanted);
    const inComment = real.read(HOOKS).replace(/brainHooks\(/g, "// brainHooks(\n void (");
    expect(memoryDoorFindings(repoWith({ ...writing, [HOOKS]: inComment })).join("\n")).toMatch(wanted);
    const noHooks = real.read(REGISTRY).replace(/^\s*hooks: .*$/gm, "");
    expect(noHooks).not.toBe(real.read(REGISTRY));
    expect(memoryDoorFindings(repoWith({ ...writing, [REGISTRY]: noHooks })).join("\n")).toMatch(wanted);
    // A Lab that writes nothing owes nothing, and one without lists yet is judged by its services.
    expect(memoryDoorFindings(repoWith({ [REGISTRY]: noHooks }))).toEqual([]);
    expect(memoryDoorFindings(repoWith({ ...writing, [REGISTRY]: null, [HOOKS]: null }))).toEqual([]);
  });

  describe("a Lab without things that still writes into The Brain (contract 24z.14 a)", () => {
    const REASON =
      "Events belong to an organisation and the weekly digest to the whole company; no row of this Lab has an owner.";
    const TENANT = "src/server/services/platform-delete.ts";
    const PERSON = "src/server/services/platform-delete-member.ts";
    const registry = (types: string, after: string) =>
      `import { defineAccessRegistry } from "@/lib/platform-client/core/access-list";
export const accessRegistry = defineAccessRegistry({
  productKey: LAB_KEY,
  ${types},
  companyKeys: { table: "api_keys" },
});
export type AccessType = string;
${after}`;
    const said = (reason: string) => `export const NO_TABLES =\n  "${reason}";\n`;
    const found = (types: string, after: string, more: Record<string, string> = {}) =>
      memoryDoorFindings(
        repoWith({ [MANIFEST]: listNotesWrites, [HOOKS]: null, [REGISTRY]: registry(types, after), ...more }),
      );
    const wantsHooks = [expect.stringMatching(/^src\/lib\/access\/registry\.ts: .*no type has hooks that forget/)];
    const withoutForget = (rel: string) => ({
      [rel]: real.read(rel).replace(/\b(forgetMemoryMany|forgetMemory|forgetDeletedObjects)\s*\(/g, "noop("),
    });

    it("passes with an empty registry and the written reason: there is no type to hook", () => {
      expect(found("types: {}", said(REASON))).toEqual([]);
      expect(found("types: {\n    // none\n  }", `export const NO_TABLES: string = \`${REASON}\`;\n`)).toEqual([]);
    });

    it("fails without a reason", () => {
      expect(found("types: {}", "")).toEqual(wantsHooks);
      // Not exported is not said: the guard of unfiltered queries could not read it.
      expect(found("types: {}", said(REASON).replace("export ", ""))).toEqual(wantsHooks);
    });

    it("fails with a reason under 60 characters, spaces around it not counted", () => {
      expect(found("types: {}", said("x".repeat(59)))).toEqual(wantsHooks);
      expect(found("types: {}", said(`${"x".repeat(59)}${" ".repeat(20)}`))).toEqual(wantsHooks);
      expect(found("types: {}", said("x".repeat(60)))).toEqual([]);
    });

    it("fails with a reason that only stands in a comment", () => {
      expect(found("types: {}", `// ${said(REASON).replace("\n", " ")}`)).toEqual(wantsHooks);
      expect(found("types: {}", `/*\n${said(REASON)}*/\n`)).toEqual(wantsHooks);
    });

    it("fails with a type that has no hooks, whatever the reason says", () => {
      const event = 'event: { table: "events" }';
      expect(found(`types: { ${event} }`, said(REASON))).toEqual(wantsHooks);
      // The empty form elsewhere in the file does not speak for the registry.
      expect(found(`// types: {}\n  types: { ${event} }`, said(REASON))).toEqual(wantsHooks);
      expect(found(`note: "types: {}",\n  types: { ${event} }`, said(REASON))).toEqual(wantsHooks);
      expect(found(`types: { ${event} }`, `${said(REASON)}export const other = { types: {} };\n`)).toEqual(wantsHooks);
      expect(found(`types: { ${event} },\n  more: { types: {} }`, said(REASON))).toEqual(wantsHooks);
      expect(found(`"types": { ${event} },\n  more: { types: {} }`, said(REASON))).toEqual(wantsHooks);
      expect(found("types: {},\n  ...moreOfIt", said(REASON))).toEqual(wantsHooks);
      expect(found("types: { ...EVENTS }", said(REASON))).toEqual(wantsHooks);
      expect(found("types", said(REASON))).toEqual(wantsHooks);
    });

    it("fails when the empty registry is not the one the file exports", () => {
      const event = '{ event: { table: "events" } }';
      const file = (body: string) =>
        memoryDoorFindings(
          repoWith({ [MANIFEST]: listNotesWrites, [HOOKS]: null, [REGISTRY]: `${body}\n${said(REASON)}` }),
        );
      const real = `export const accessRegistry = defineAccessRegistry({ productKey: K, types: ${event} });`;
      const empty = "defineAccessRegistry({ productKey: K, types: {} })";
      expect(file(`export const accessRegistry = ${empty};`)).toEqual([]);
      expect(file(`export const accessRegistry: AccessRegistry = ${empty}`)).toEqual([]);
      expect(file(`export const accessRegistry = defineAccessRegistry({ types: {} , } );`)).toEqual([]);
      // The word in a string or a comment is no second call.
      expect(file(`// defineAccessRegistry( comes from the package\nconst why = "defineAccessRegistry(x)";\nexport const accessRegistry = ${empty};`)).toEqual([]);
      for (const body of [
        `const none = ${empty};\n${real}`,
        `${real}\nconst none = ${empty};`,
        `const said = 'defineAccessRegistry({ types: {} })';\n${real}`,
        "const said = `export const accessRegistry = defineAccessRegistry({ types: {} });`;\n" + real,
        `const said = 'export const accessRegistry = defineAccessRegistry({ types: {} });';\n${real}`,
        `export const accessRegistry = defineAccessRegistry({ types: {}, types });`,
        `export const accessRegistry = defineAccessRegistry({ types: {}, ["types"]: EVENTS });`,
        `export const accessRegistry = defineAccessRegistry({ types: {}, [name]: EVENTS });`,
        `export const accessRegistry = defineAccessRegistry({ types: {}, "types": EVENTS });`,
        `export const accessRegistry = defineAccessRegistry({ types: {}, get types() { return EVENTS; } });`,
        `export const accessRegistry = defineAccessRegistry({ types: {} && withThings });`,
        `export const accessRegistry = defineAccessRegistry({ types: {} as Things });`,
        `export const accessRegistry = withEvents(${empty});`,
        `export const accessRegistry = ${empty}.with(EVENTS);`,
        `export const accessRegistry = ${empty} && REAL;`,
        `export const accessRegistry = defineAccessRegistry({ types: {} }, EVENTS);`,
        `const none = ${empty};\nexport { real as accessRegistry };`,
        `const none = ${empty};\nexport const accessRegistry = defineAccessRegistry<X>({ types: ${event} });`,
        `const make = defineAccessRegistry;\nconst none = ${empty};\nexport const accessRegistry = make({ types: ${event} });`,
        `const make = defineAccessRegistry;\nexport const other = make({ types: ${event} });\nexport const accessRegistry = ${empty};`,
      ])
        expect(file(body), body).toEqual(wantsHooks);
    });

    it("fails when either delete path does not forget: that stays a duty", () => {
      for (const rel of [TENANT, PERSON])
        expect(found("types: {}", said(REASON), withoutForget(rel)), rel).toEqual([
          `${rel} deletes without forgetting in The Brain (call forgetMemory/forgetMemoryMany from src/lib/platform/memory.ts)`,
        ]);
    });
  });

  it("accepts hooks of the older form, and `brainHooks(` nowhere but in the hooks", () => {
    const writing = { [MANIFEST]: listNotesWrites };
    const older = "export const memoryHooks = { onHidden: async () => void (await forgetDeletedObjects(o, r)) };";
    expect(memoryDoorFindings(repoWith({ ...writing, [HOOKS]: older }))).toEqual([]);
    const service = "src/server/services/notes.ts";
    const only = (call: string) =>
      memoryDoorFindings(repoWith({ ...writing, [service]: OWN_DELETE.replace("forgetDeletedObjects(", call) })).join("\n");
    expect(only("brainHooks(")).toMatch(/notes\.ts writes to The Brain and deletes rows, but never forgets/);
    // The mark in the same transaction is the way of a Lab with followers.
    expect(only("markForBrain(")).toBe("");
  });

  it("reports a direct write into The Brain in a Lab with followers, but for a file with its reason", () => {
    const rel = "src/server/services/digest.ts";
    const found = (text: string, more: Record<string, string> = {}) =>
      memoryDoorFindings({ ...repoWith({ [rel]: text, ...more }), files: () => [rel, "src/lib/access/brain-follow.ts"] });
    const direct = "export const save = async () => void (await client.remember(who, what));\n";
    const wanted = [
      `${rel} writes to The Brain past the list (call markForBrain in the transaction of the change and say what is worth knowing in entriesOf, ${HOOKS}; a file with a delivery of its own exports WRITES_TO_THE_BRAIN_ITSELF with the reason)`,
    ];
    expect(found(direct)).toEqual(wanted);
    expect(found("export const job = enqueueRemember(what);\n")).toEqual(wanted);
    expect(found("// never remember( here\nexport const rememberAll = 1;\n")).toEqual([]);
    expect(found(`${direct}export const WRITES_TO_THE_BRAIN_ITSELF = "because";\n`)).toEqual(wanted);
    const reason = "This Lab hands every write to its own delivery table, which asks brainTargetOf first.";
    expect(found(`${direct}export const WRITES_TO_THE_BRAIN_ITSELF =\n  "${reason}";\n`)).toEqual([]);
    // No followers: this Lab is judged by its delete paths alone, as before.
    expect(found(direct, { [HOOKS]: "export const memoryHooks = {};" })).toEqual([]);
  });

  it("knows the other ways to write as well: a share, and a function taken off the client", () => {
    const rel = "src/server/services/digest.ts";
    const found = (text: string) => memoryDoorFindings({ ...repoWith({ [rel]: text }), files: () => [rel] });
    const red = [expect.stringContaining(`${rel} writes to The Brain past the list`)];
    for (const from of ["@/lib/platform/memory", "@/lib/brain-client"])
      for (const line of [
        "await brain()?.share(who, { id, brain });",
        "const { remember } = brain()!;\nawait remember(who, what);",
        "const { forget, share: hand } = client;\nawait hand(who, what);",
        "const send = client.remember;",
        'await client["share"](who, what);',
      ])
        expect(found(`import { brain } from "${from}";\n${line}\n`), line).toEqual(red);
    // Without The Brain in the file these are ordinary words, and so is the share dialog of a browser.
    expect(found("await dialog.share(note);\nconst { share } = props;\n")).toEqual([]);
    expect(found('import { brain } from "@/lib/platform/memory";\nawait navigator.share(card);\nawait brain()?.recall(who, q);\n')).toEqual([]);
    expect(found('import { sourceRefOf } from "@/lib/platform/memory";\nexport const share = { remember: true };\n')).toEqual([]);
  });

  it("the frame check hands the files of the Lab in", () => {
    expect(real.read("scripts/check-frame.mjs")).toMatch(/memoryDoorFindings\(\{[^}]*files: \(\) => codeFilesIn\(ctx, \["src"\]/);
  });

  it("a storage or map delete is no row delete; every row delete still counts", () => {
    // Not rows: a stored file, an in-memory set or map.
    expect(deletesRows("await getStorage().delete(stamped.key);")).toBe(false);
    expect(deletesRows("seen.delete(id);\npending.delete(key)")).toBe(false);
    expect(deletesRows("await this.storage.delete(file.path);")).toBe(false);
    // Rows, every spelling: still fails without a forget.
    expect(deletesRows("await db.thing.delete({ where: { id } });")).toBe(true);
    expect(deletesRows("await tx.thing.delete(\n  args,\n);")).toBe(true);
    expect(deletesRows("await repo.delete({ where: { id } });")).toBe(true);
    expect(deletesRows("await db.thing.deleteMany();")).toBe(true);
    expect(deletesRows("await storage.deleteMany({ where: {} });")).toBe(true);
    expect(deletesRows('await db.$executeRaw`DELETE FROM things WHERE id = ${id}`;')).toBe(true);
    expect(deletesRows("await prisma.thing\n  .delete(args);")).toBe(true);
  });

  it("reads braces inside strings as text, not as structure", () => {
    const entries = objectEntries(`{
      a: { path: "/x/{id}", memory: { excluded: "a reason long enough" } },
      // b: { memory: none },
      c: { path: \`/\${"{"}\`, memory: X },
    }`);
    expect(entries.map((e) => [e.name, e.props.get("memory")])).toEqual([
      ["a", '{ excluded: "a reason long enough" }'],
      ["c", "X"],
    ]);
  });
});

describe("a forget names its reason (contract 1.5, block 14)", () => {
  const SERVICE = "src/server/services/digest.ts";
  const IMPORT =
    'import { brain, forgetDeletedObjects, forgetMemory, forgetMemoryMany } from "@/lib/platform/memory";\n';
  const found = (body: string, more: Record<string, string> = {}, head = IMPORT) =>
    memoryDoorFindings({ ...repoWith({ [SERVICE]: `${head}${body}\n`, ...more }), files: () => [SERVICE] });
  const red = [expect.stringContaining(`${SERVICE}:2 `)];

  it("a forget without a reason is a finding, at every way to forget", () => {
    for (const line of [
      "await forgetMemory(org, { sourceRef });",
      "await forgetMemoryMany(org, refs);",
      "await forgetDeletedObjects(org, refs);",
      "await forgetMemory(org, { sourceRef }, undefined);",
      "await forgetMemory(org, { sourceRef }, {});",
      'await forgetMemory(org, { sourceRef }, { decidedByUserId: "u" });',
      "await client.forget(who, { sourceRef });",
      'await brain()?.forget(who, { sourceRefPrefix: "note:" });',
    ])
      expect(found(line), line).toEqual(red);
    expect(found("await forgetMemory(org, { sourceRef });")[0]).toContain("without a reason");
  });

  it("a comment or a text with the word reason does not count", () => {
    for (const line of [
      'await forgetMemory(org, { sourceRef }, { /* reason: "source_forbids" */ });',
      'await client.forget(who, { sourceRef } /* reason: "source_forbids" */);',
      'await client.forget(who, { sourceRef: "reason: source_forbids" });',
    ])
      expect(found(line), line).toEqual(red);
  });

  it("is quiet for a reason that is named, or that only the type check can see", () => {
    for (const line of [
      'await forgetMemory(org, { sourceRef }, { reason: "source_forbids" });',
      'await forgetMemory(org, { sourceRef }, { reason: "owner_deleted", decidedByUserId: me });',
      "await forgetMemory(org, { sourceRef }, { reason });",
      "await forgetMemoryMany(org, refs, why);",
      "await forgetDeletedObjects(org, refs, { ...why });",
      'await client.forget(who, { sourceRef, reason: "customer_leaves" });',
      "await client.forget(who, { ...what, ...why });",
      "await client.forget(who, request);",
    ])
      expect(found(line), line).toEqual([]);
  });

  it("reads the words from the copy of the client and repeats none", () => {
    const line = 'await forgetMemory(org, { sourceRef }, { reason: "because" });';
    expect(found(line)).toEqual([expect.stringContaining('"because"')]);
    const narrowed = { "src/lib/brain-client/forget-reasons.ts": 'export const FORGET_REASONS = ["because"] as const;\n' };
    expect(found(line, narrowed)).toEqual([]);
    expect(found('await forgetMemory(org, { sourceRef }, { reason: "source_forbids" });', narrowed)).toEqual(red);
  });

  it("takes a definition, a text and another forget for what they are", () => {
    for (const body of [
      "export async function forgetMemory(org: string) {}",
      'const hint = "call forgetMemory(org) later";',
      "// forgetDeletedObjects(org, refs);",
      "tokens.forget(request);",
    ])
      expect(found(body), body).toEqual([]);
    // Without The Brain in the file a `forget` of two arguments is somebody else's.
    expect(found("cache.forget(key, value);", {}, "const cache = makeCache();\n")).toEqual([]);
  });

  it("the frame's own code names a reason at every forget", () => {
    const files = (readdirSync(path.join(root, "src"), { recursive: true }) as string[])
      .map((rel) => `src/${rel.replace(/\\/g, "/")}`)
      .filter((rel) => /\.(ts|tsx|mjs|js)$/.test(rel));
    expect(files).toContain("src/server/services/platform-delete-member.ts");
    const findings = memoryDoorFindings({ ...real, files: () => files });
    expect(findings.filter((f) => /without a reason|does not know/.test(f))).toEqual([]);
  });

  it("knows the kind question, and says that a company on the old store refuses it", () => {
    expect(MEMORY_KINDS).toContain("question");
    const asked = manifest.replace(
      /(getNote: \{[\s\S]*?)memory: NOTES_ARE_RAW_MATERIAL,/,
      '$1memory: { writes: ["question"], reads: false },',
    );
    const findings = memoryDoorFindings(repoWith({ [MANIFEST]: asked })).join("\n");
    expect(findings).toMatch(/getNote\.memory writes question.*old store refuses/);
    expect(findings).not.toMatch(/unknown kinds/);
  });
});

describe("the types that say they never wrote into The Brain", () => {
  /** A hooks file with one follower of each kind, the second one kept in a constant. */
  const hooks = `import { brainHooks, type BrainFollower } from "@/lib/access/brain-marks";
const DRAFTS = { neverWrote: "Drafts never left this Lab.", addressesOf: async () => [] };
export const brainFollowers: Readonly<Record<string, BrainFollower>> = {
  report: {
    // neverWrote in a comment is no claim.
    entriesOf: async () => [],
    addressesOf: async (_sql, { id }) => [\`report:\${id}\`],
  },
  folder: {
    neverWrote: "Folders hold no text of their own.",
    addressesOf: async (_sql, { id }) => [\`folder:\${id}\`],
  },
  draft: DRAFTS,
};
export const memoryHooks = brainHooks(brainFollowers);
`;

  it("names each with its reason, and no other", () => {
    const notes = neverWroteNotes(repoWith({ [HOOKS]: hooks }));
    expect(notes).toEqual([
      expect.stringMatching(/"folder".*Folders hold no text of their own\./),
      expect.stringMatching(/neverWrote.*cannot name/),
    ]);
    expect(notes.join()).not.toContain('"report"');
  });

  it("says nothing where no follower uses the word", () => {
    const without = hooks
      .replace('neverWrote: "Folders hold no text of their own.",', "")
      .replace('neverWrote: "Drafts never left this Lab.", ', "");
    expect(neverWroteNotes(repoWith({ [HOOKS]: without }))).toEqual([]);
    expect(neverWroteNotes(repoWith({ [HOOKS]: null }))).toEqual([]);
  });

  it("names the two example types of the template", () => {
    expect(neverWroteNotes(real)).toEqual([
      expect.stringContaining('"note"'),
      expect.stringContaining('"note_section"'),
    ]);
  });
});

describe("the manifest's memory declarations (typed)", () => {
  it("every function declares a memory door with known kinds or a reason", () => {
    for (const [id, entry] of Object.entries(FUNCTIONS)) {
      const door = (entry as { memory?: MemoryDoor }).memory;
      expect(door, `${id} has no memory door`).toBeDefined();
      if (!door) continue;
      if ("excluded" in door) {
        expect(door.excluded.trim().length, `${id} needs a reason`).toBeGreaterThan(10);
      } else {
        for (const kind of door.writes) expect(MEMORY_KINDS, `${id} writes ${kind}`).toContain(kind);
        expect(typeof door.reads).toBe("boolean");
      }
    }
  });
});
