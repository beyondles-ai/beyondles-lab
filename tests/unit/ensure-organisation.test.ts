import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The organisation mirror follows the Suite, but it writes only when something
 * changed, and a real name is never replaced by the slug when the Suite sends
 * no organisation name.
 */

vi.mock("server-only", () => ({}));

const h = vi.hoisted(() => ({
  row: null as { id: string; slug: string; name: string } | null,
  findUnique: vi.fn(),
  upsert: vi.fn(),
  update: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  getSession: async () => null,
  getAuthToken: async () => undefined,
  organisationDisplayName: (s: { organisationName?: string; organisationSlug: string }) =>
    s.organisationName?.trim() || s.organisationSlug,
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/db", () => ({
  db: { organisation: { findUnique: h.findUnique, upsert: h.upsert, update: h.update } },
}));

import type { PlatformSession } from "@/lib/auth";
import { ensureOrganisation, ensureOrganisationById } from "@/lib/rbac";

const ORG = "11111111-1111-4111-8111-111111111111";

function session(extra: Partial<PlatformSession> = {}): PlatformSession {
  return {
    userId: "22222222-2222-4222-8222-222222222222",
    email: "anna@example.test",
    name: "Anna",
    role: "member",
    organisationId: ORG,
    organisationSlug: "acme",
    ...extra,
  } as PlatformSession;
}

beforeEach(() => {
  h.row = null;
  h.findUnique.mockReset().mockImplementation(async () => h.row);
  h.upsert.mockReset();
  h.update.mockReset();
});

describe("ensureOrganisation", () => {
  it("creates the mirror row once, with the name the Suite sent", async () => {
    await ensureOrganisation(session({ organisationName: "Acme GmbH" }));
    expect(h.upsert).toHaveBeenCalledTimes(1);
    expect(h.upsert.mock.calls[0][0].create).toEqual({ id: ORG, slug: "acme", name: "Acme GmbH" });
    expect(h.upsert.mock.calls[0][0].update).toEqual({});
    expect(h.update).not.toHaveBeenCalled();
  });

  it("writes nothing when name and slug are unchanged", async () => {
    h.row = { id: ORG, slug: "acme", name: "Acme GmbH" };
    await ensureOrganisation(session({ organisationName: "Acme GmbH" }));
    expect(h.upsert).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it("does not overwrite a real name with the slug when the Suite sends none", async () => {
    h.row = { id: ORG, slug: "acme", name: "Acme GmbH" };
    await ensureOrganisation(session());
    expect(h.update).not.toHaveBeenCalled();
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it("follows a new slug without touching the real name", async () => {
    h.row = { id: ORG, slug: "acme", name: "Acme GmbH" };
    await ensureOrganisation(session({ organisationSlug: "acme-new" }));
    expect(h.update).toHaveBeenCalledWith({ where: { id: ORG }, data: { slug: "acme-new" } });
  });

  it("follows a renamed organisation", async () => {
    h.row = { id: ORG, slug: "acme", name: "Acme GmbH" };
    await ensureOrganisation(session({ organisationName: "Acme AG" }));
    expect(h.update).toHaveBeenCalledWith({ where: { id: ORG }, data: { name: "Acme AG" } });
  });

  it("replaces a placeholder name (the id or the old slug) with the slug", async () => {
    h.row = { id: ORG, slug: ORG, name: ORG };
    await ensureOrganisation(session());
    expect(h.update).toHaveBeenCalledWith({ where: { id: ORG }, data: { slug: "acme", name: "acme" } });
  });
});

/**
 * A page load fires many requests at once. For a brand-new organisation each
 * of them sees "no row" and tries to create it; the database lets one win and
 * refuses the rest with a unique violation (Prisma P2002). None of those
 * requests may fail because of that, and no other error may be swallowed.
 */
describe("first visit under parallel requests", () => {
  function uniqueViolation(): Error {
    return Object.assign(new Error("Unique constraint failed on the fields: (`id`)"), { code: "P2002" });
  }

  function raceLikeTheDatabase(): void {
    // Every caller reads "missing" before any insert lands, the first insert
    // wins, the others hit the unique constraint.
    let created = false;
    h.findUnique.mockImplementation(async () => (created ? h.row : null));
    h.upsert.mockImplementation(async (args: { create: { id: string; slug: string; name: string } }) => {
      await new Promise((r) => setTimeout(r, 1));
      if (created) throw uniqueViolation();
      created = true;
      h.row = args.create;
      return h.row;
    });
  }

  it("ensureOrganisation: 12 parallel first visits all succeed", async () => {
    raceLikeTheDatabase();
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, () => ensureOrganisation(session({ organisationName: "Acme GmbH" }))),
    );
    expect(results.filter((r) => r.status === "rejected")).toEqual([]);
    expect(h.row).toEqual({ id: ORG, slug: "acme", name: "Acme GmbH" });
  });

  it("ensureOrganisationById: 12 parallel first calls all succeed", async () => {
    raceLikeTheDatabase();
    const results = await Promise.allSettled(Array.from({ length: 12 }, () => ensureOrganisationById(ORG)));
    expect(results.filter((r) => r.status === "rejected")).toEqual([]);
  });

  it("still fails on any other database error", async () => {
    h.upsert.mockRejectedValue(Object.assign(new Error("connection lost"), { code: "P1001" }));
    await expect(ensureOrganisation(session())).rejects.toThrow("connection lost");
    await expect(ensureOrganisationById(ORG)).rejects.toThrow("connection lost");
  });
});
