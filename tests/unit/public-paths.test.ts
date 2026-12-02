import { describe, expect, it } from "vitest";
import { FRAME_PUBLIC_PATHS, isPublicPath, matchesPublicPath } from "@/lib/public-paths-rules";
import { LAB_PUBLIC_PATHS } from "@/lib/public-paths";

describe("public paths (Dev #496, item 5)", () => {
  it("matches whole path segments only", () => {
    expect(matchesPublicPath("/share", "/share")).toBe(true);
    expect(matchesPublicPath("/share/abc", "/share")).toBe(true);
    expect(matchesPublicPath("/sharex", "/share")).toBe(false);
    expect(matchesPublicPath("/share/abc", "/share/")).toBe(true);
  });

  it("keeps the frame list and adds the Lab list", () => {
    expect(FRAME_PUBLIC_PATHS).toContain("/api/v1");
    expect(isPublicPath("/api/health", [])).toBe(true);
    expect(isPublicPath("/share/abc", [{ path: "/share", reason: "public share page" }])).toBe(true);
    expect(isPublicPath("/share/abc", [])).toBe(false);
    expect(isPublicPath("/dashboard", [{ path: "/share", reason: "x" }])).toBe(false);
  });

  it("the template ships an empty Lab list", () => {
    expect(LAB_PUBLIC_PATHS).toEqual([]);
  });
});
