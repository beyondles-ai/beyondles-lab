import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

/**
 * The link of a notice that asks for a decision ends in `access=requests` or
 * `access=consent`. The shared button opens the dialog for it by itself; a page
 * that opens the dialog from a button of its own has to call `useAccessLink`
 * (src/components/share/access), or the link opens nothing.
 */
const src = path.resolve(__dirname, "../../src");

describe("the link of a notice opens the dialog", () => {
  const own = readdirSync(src, { recursive: true, encoding: "utf8" })
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => file.endsWith(".tsx") && !file.startsWith("components/share/"))
    .map((file) => ({ file, text: readFileSync(path.join(src, file), "utf8") }));

  it("the page of a thing uses the shared button", () => {
    expect(own.some(({ text }) => /<AccessButton\b/.test(text))).toBe(true);
  });

  it("whoever renders the dialog without it calls the hook", () => {
    expect(own.filter(({ text }) => /<AccessDialog\b/.test(text) && !text.includes("useAccessLink(")).map(({ file }) => file)).toEqual([]);
  });
});
