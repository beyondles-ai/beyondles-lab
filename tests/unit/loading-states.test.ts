import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

/**
 * A loading.tsx in or above a page that calls notFound() turns its 404 into
 * HTTP 200 (docs/FRAME.md 3a, block 13 of check:frame). Such a page decides
 * not-found first and wraps only its slow part in <Suspense> with
 * <PageState variant="loading" />. This test stays in every Lab.
 */

const appDir = path.resolve(__dirname, "..", "..", "src", "app");

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
}

const code = (file: string): string =>
  readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");

describe("loading states keep real 404s", () => {
  const files = walk(appDir).map((f) => f.split(path.sep).join("/"));
  const notFoundPages = files.filter((f) => /\/page\.[jt]sx?$/.test(f) && /\bnotFound\s*\(/.test(code(f)));

  it("has no loading.tsx in or above a page that calls notFound()", () => {
    const offending = files
      .filter((f) => /\/loading\.[jt]sx?$/.test(f))
      .flatMap((loading) => {
        const dir = loading.slice(0, loading.lastIndexOf("/") + 1);
        return notFoundPages.filter((page) => page.startsWith(dir)).map((page) => `${loading} above ${page}`);
      });
    expect(offending).toEqual([]);
  });
});
