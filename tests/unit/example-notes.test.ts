import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

/**
 * Tests of the template's EXAMPLE (the `Note` object, its `notes` table, its
 * `expire-notes` worker route and its retention trigger in migration 0003).
 * They are not frame tests: a Lab that replaces the example deletes this file
 * together with the example (docs/BUILDING.md, "Replace the example"). The
 * frame tests next to it hold in every Lab and never name the example.
 */

vi.mock("server-only", () => ({}));
const noteCount = vi.fn<(args?: unknown) => Promise<number>>(async () => 0);
vi.mock("@/lib/db", () => ({ db: { note: { count: (args?: unknown) => noteCount(args) } } }));

import { accessRegistry } from "@/lib/access/registry";
import { prismaRetentionStore } from "@/server/jobs/jobs";
import { SCHEDULED_JOBS } from "@/server/jobs/heartbeat";
import { RETENTION_REGISTRY } from "@/server/retention/registry";
import { PERSON_PLAN } from "@/server/services/platform-delete-member";

const root = path.resolve(__dirname, "..", "..");

describe("example: notes retention", () => {
  it("the database store counts only notes not yet redacted", async () => {
    noteCount.mockClear();
    await prismaRetentionStore.countLive("notes");
    expect(noteCount).toHaveBeenCalledWith({ where: { redactedAt: null } });
  });

  it("the database trigger in migration 0003 refuses the write-back", () => {
    const sql = readFileSync(path.join(root, "prisma", "migrations", "0003_retention_and_job_runs", "migration.sql"), "utf8");
    expect(sql).toMatch(/BEFORE UPDATE ON "notes"/);
    for (const column of RETENTION_REGISTRY.find((e) => e.table === "notes")!.personalColumns) {
      expect(sql).toContain(`NEW."${column}" IS DISTINCT FROM OLD."${column}"`);
    }
  });
});

describe("example: expire-notes worker route", () => {
  it("is a framed runJob call and a scheduled job, so the heartbeat watches it", () => {
    const route = readFileSync(path.join(root, "src", "app", "api", "v1", "worker", "expire-notes", "route.ts"), "utf8");
    expect(route).toMatch(/\brunJob\(\s*"expire-notes"/);
    expect(SCHEDULED_JOBS.map((j) => j.name)).toContain("expire-notes");
  });
});

describe("example: notes delete paths", () => {
  it("no service of the example deletes a row itself, and The Brain follows every list", () => {
    const dir = path.join(root, "src", "server", "services");
    const files = readdirSync(dir).filter((name) => /^notes?[.-]/.test(name));
    expect(files.sort()).toEqual(["note-public.ts", "note-sections.ts", "note-summary.ts", "notes.ts"]);
    // Trash and erasure go through the access lists, whose hooks mark for The Brain
    // (src/lib/access/hooks.ts, proven in tests/db/memory-follows.db.test.ts).
    for (const file of files) expect(readFileSync(path.join(dir, file), "utf8"), file).not.toMatch(/\.delete(Many)?\(/);
    for (const type of Object.values(accessRegistry.types)) {
      expect(Object.keys(type.hooks ?? {}).sort(), type.name).toEqual(["onAccessChanged", "onHidden", "onNarrowed", "onPurge", "onShown"]);
    }
  });

  it("the person deletion plan covers notes.ownerUserId", () => {
    expect(PERSON_PLAN.map((e) => `${e.table}.${e.column}`)).toContain("notes.ownerUserId");
  });
});
