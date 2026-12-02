import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.resetModules();
  vi.doUnmock("@/lib/health-extra");
});

async function health(): Promise<Record<string, unknown>> {
  const { GET } = await import("@/app/api/health/route");
  return (await GET().json()) as Record<string, unknown>;
}

describe("Lab-owned health fields", () => {
  it("the template adds no field", async () => {
    const body = await health();
    expect(body.status).toBe("ok");
    expect(body).not.toHaveProperty("labFields");
  });

  it("spreads the Lab's fields first, so frame fields win", async () => {
    vi.doMock("@/lib/health-extra", () => ({
      labHealthFields: () => ({ worker: "ok", status: "broken", service: "other" }),
    }));
    const body = await health();
    expect(body.worker).toBe("ok");
    expect(body.status).toBe("ok");
    expect(body.service).not.toBe("other");
  });

  it("a throwing Lab function answers labFields: error, never 500", async () => {
    vi.doMock("@/lib/health-extra", () => ({
      labHealthFields: () => {
        throw new Error("boom");
      },
    }));
    const body = await health();
    expect(body.status).toBe("ok");
    expect(body.labFields).toBe("error");
  });

  it("drops non-scalar values", async () => {
    vi.doMock("@/lib/health-extra", () => ({
      labHealthFields: () => ({ ok: true, nested: { a: 1 } }),
    }));
    const body = await health();
    expect(body.ok).toBe(true);
    expect(body).not.toHaveProperty("nested");
  });
});
