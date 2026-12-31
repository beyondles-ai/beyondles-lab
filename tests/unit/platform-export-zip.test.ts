import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ files: null as unknown }));

vi.mock("server-only", () => ({}));
vi.mock("@/server/services/platform-export", () => ({
  exportOrganisation: vi.fn(async (organisationId: string) => ({
    source: "lab",
    organisationId,
    exportedAt: "t",
    entities: {},
  })),
}));
vi.mock("@/server/services/platform-export-files", () => ({
  get EXPORT_FILES() {
    return state.files;
  },
}));

import { NextRequest } from "next/server";

import { GET } from "@/app/api/platform/export/route";

const ORG = "11111111-2222-3333-4444-555555555555";

function request(accept?: string): NextRequest {
  const headers: Record<string, string> = { "x-api-key": "k" };
  if (accept) headers.accept = accept;
  return new NextRequest(`http://lab.test/api/platform/export?organisationId=${ORG}`, { headers });
}

function names(buf: Buffer): string[] {
  const out: string[] = [];
  let p = buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  while (p >= 0) {
    const len = buf.readUInt16LE(p + 28);
    out.push(buf.subarray(p + 46, p + 46 + len).toString());
    p = buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), p + 46);
  }
  return out;
}

describe("export route: streamed ZIP", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    state.files = null;
  });

  it("answers the ZIP when the Lab has files and the caller sends no Accept header", async () => {
    vi.stubEnv("PLATFORM_EXPORT_KEY", "k");
    state.files = async function* () {};
    const res = await GET(request());
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("x-organisation-id")).toBe(ORG);
  });

  it("answers the ZIP for the platform's own Accept header and for */*", async () => {
    vi.stubEnv("PLATFORM_EXPORT_KEY", "k");
    state.files = async function* () {};
    for (const accept of ["application/json, application/zip", "*/*", "application/json, */*;q=0.1", "application/*"]) {
      const res = await GET(request(accept));
      expect(res.headers.get("content-type"), accept).toBe("application/zip");
    }
  });

  it("answers JSON when the caller asks for application/json only", async () => {
    vi.stubEnv("PLATFORM_EXPORT_KEY", "k");
    state.files = async function* () {};
    for (const accept of ["application/json", "application/json; charset=utf-8", "application/json, application/zip;q=0"]) {
      const res = await GET(request(accept));
      expect(res.headers.get("content-type"), accept).toContain("application/json");
    }
  });

  it("keeps the JSON answer when the Lab has no files (EXPORT_FILES null), whatever the caller accepts", async () => {
    vi.stubEnv("PLATFORM_EXPORT_KEY", "k");
    for (const accept of [undefined, "application/zip", "application/json, application/zip"]) {
      const res = await GET(request(accept));
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(res.headers.get("x-organisation-id")).toBeNull();
    }
  });

  it("streams export.json first, files, then incomplete.json for unsafe or failed files", async () => {
    vi.stubEnv("PLATFORM_EXPORT_KEY", "k");
    const seen: string[] = [];
    state.files = async function* (organisationId: string) {
      seen.push(organisationId);
      yield { organisationId: ORG, path: "a.txt", read: async () => new TextEncoder().encode("A") };
      yield { organisationId: ORG, path: "../escape", read: async () => new Uint8Array(1) };
      yield { organisationId: ORG, path: "b.txt", read: async () => Promise.reject(new Error("gone")) };
    };
    const res = await GET(request("application/zip"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const buf = Buffer.from(await res.arrayBuffer());
    expect(seen).toEqual([ORG]);
    const list = names(buf);
    expect(list[0]).toBe("export.json");
    expect(list).toContain("files/a.txt");
    expect(list).not.toContain("files/../escape");
    expect(list.at(-1)).toBe("incomplete.json");
    const text = buf.toString("utf8");
    expect(text).toContain('"incomplete":["../escape","b.txt"]');
  });

  it("an id in capitals brings the same files: the Lab looks up in lower case, the answer echoes what was asked", async () => {
    vi.stubEnv("PLATFORM_EXPORT_KEY", "k");
    const stored = "aabbccdd-2222-3333-4444-555555555555";
    const seen: string[] = [];
    state.files = async function* (organisationId: string) {
      seen.push(organisationId);
      yield { organisationId: stored, path: "a.txt", read: async () => new TextEncoder().encode("A") };
      yield { organisationId: ORG, path: "foreign.txt", read: async () => new TextEncoder().encode("B") };
    };
    const url = `http://lab.test/api/platform/export?organisationId=${stored.toUpperCase()}`;
    const res = await GET(new NextRequest(url, { headers: { "x-api-key": "k" } }));
    expect(res.headers.get("x-organisation-id")).toBe(stored.toUpperCase());
    const list = names(Buffer.from(await res.arrayBuffer()));
    expect(seen).toEqual([stored]);
    expect(list).toEqual(["export.json", "files/a.txt", "incomplete.json"]);
  });

  it("leaves out a small file that fails half way and names it in incomplete.json", async () => {
    vi.stubEnv("PLATFORM_EXPORT_KEY", "k");
    const half = new Uint8Array(1000).fill(65);
    state.files = async function* () {
      yield {
        organisationId: ORG,
        path: "signed.pdf",
        read: async function* () {
          yield half;
          throw new Error("disk read failed");
        },
      };
      yield { organisationId: ORG, path: "ok.txt", read: async () => new TextEncoder().encode("fine") };
    };
    const buf = Buffer.from(await (await GET(request("application/zip"))).arrayBuffer());
    const list = names(buf);
    expect(list).not.toContain("files/signed.pdf");
    expect(list).toContain("files/ok.txt");
    expect(buf.includes(Buffer.from(half))).toBe(false);
    expect(buf.toString("utf8")).toContain('"incomplete":["signed.pdf"]');
  });

  it("aborts the download when a file above the spool limit fails half way, so no archive looks valid", async () => {
    vi.stubEnv("PLATFORM_EXPORT_KEY", "k");
    const chunk = new Uint8Array(1024 * 1024);
    state.files = async function* () {
      yield {
        organisationId: ORG,
        path: "big.bin",
        read: async function* () {
          for (let i = 0; i < 20; i += 1) yield chunk; // 20 MiB, above the 16 MiB spool
          throw new Error("disk read failed");
        },
      };
    };
    const res = await GET(request("application/zip"));
    expect(res.status).toBe(200);
    await expect(res.arrayBuffer()).rejects.toThrow();
  });

  it("asks the export for file references only when the files are in the archive, and marks a JSON answer", async () => {
    vi.stubEnv("PLATFORM_EXPORT_KEY", "k");
    const { exportOrganisation } = await import("@/server/services/platform-export");
    const spy = vi.mocked(exportOrganisation);
    spy.mockClear();
    state.files = async function* () {};
    const json = await (await GET(request("application/json"))).json();
    expect(spy).toHaveBeenLastCalledWith(ORG, { filesInArchive: false });
    expect(json.files).toEqual({ included: false, reason: expect.stringContaining("application/zip") });
    await GET(request("application/zip"));
    expect(spy).toHaveBeenLastCalledWith(ORG, { filesInArchive: true });
    state.files = null;
    const plain = await (await GET(request("application/json"))).json();
    expect(plain.files).toBeUndefined();
  });

  it("drops a file of another organisation and does not name it", async () => {
    vi.stubEnv("PLATFORM_EXPORT_KEY", "k");
    state.files = async function* () {
      yield { organisationId: ORG, path: "mine.txt", read: async () => new TextEncoder().encode("M") };
      yield { organisationId: "00000000-0000-4000-8000-000000000999", path: "theirs.txt", read: async () => new TextEncoder().encode("T") };
    };
    const buf = Buffer.from(await (await GET(request("application/zip"))).arrayBuffer());
    expect(names(buf)).toContain("files/mine.txt");
    expect(names(buf)).not.toContain("files/theirs.txt");
    expect(buf.toString("utf8")).not.toContain("theirs.txt");
  });

  it("checks the key before anything, also for a ZIP request", async () => {
    vi.stubEnv("PLATFORM_EXPORT_KEY", "other");
    state.files = async function* () {};
    for (const accept of ["application/zip", undefined]) {
      const res = await GET(request(accept));
      expect(res.status).toBe(401);
      expect(res.headers.get("content-type")).toContain("application/json");
    }
  });
});
