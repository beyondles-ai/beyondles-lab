import { describe, expect, it } from "vitest";

import { LAB_DEV_PORT } from "@/lib/lab";
import { publicBaseUrl, selfBaseUrl } from "@/lib/self-address";

/** The Lab's own addresses (docs/FRAME.md 7c, block 29). */

describe("publicBaseUrl", () => {
  it("is NEXT_PUBLIC_APP_URL without the trailing slash", () => {
    expect(publicBaseUrl({ NEXT_PUBLIC_APP_URL: "https://lab.example.test/" })).toBe("https://lab.example.test");
    expect(publicBaseUrl({ NEXT_PUBLIC_APP_URL: " https://x.test/base/ " })).toBe("https://x.test/base");
  });
  it("is null when missing, broken or not http(s)", () => {
    expect(publicBaseUrl({})).toBeNull();
    expect(publicBaseUrl({ NEXT_PUBLIC_APP_URL: "not a url" })).toBeNull();
    expect(publicBaseUrl({ NEXT_PUBLIC_APP_URL: "javascript:alert(1)" })).toBeNull();
  });
});

describe("selfBaseUrl", () => {
  it("the named setting first, then the loopback on PORT, then the dev port", () => {
    expect(selfBaseUrl({ MCP_SELF_BASE_URL: "http://proxy:9/", PORT: "3000" })).toBe("http://proxy:9");
    expect(selfBaseUrl({ PORT: "3000" })).toBe("http://127.0.0.1:3000");
    expect(selfBaseUrl({})).toBe(`http://127.0.0.1:${LAB_DEV_PORT}`);
  });
  it("never builds an address from a strange PORT value", () => {
    expect(selfBaseUrl({ PORT: "3000@evil.test" })).toBe(`http://127.0.0.1:${LAB_DEV_PORT}`);
  });
  it("takes nothing from a request (it has no request argument)", () => {
    expect(selfBaseUrl.length).toBe(0);
  });
});
