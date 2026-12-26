import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

/**
 * Unit tests run in Node against the pure helpers and the service layer. No
 * React rendering here on purpose: the UI is thin, the logic that can be
 * wrong (tenant filter, access rules, export, key checks) is not in JSX.
 */
export default defineConfig({
  test: {
    environment: "node",
    globals: true,
    // CI pull request variables never reach a check started by a test.
    setupFiles: ["tests/support/ci-env.ts"],
    include: ["tests/**/*.{test,spec}.ts", "src/**/*.{test,spec}.ts"],
    // tests/db needs a real database: `npm run test:db` (tests/db/vitest.config.ts).
    // So does tests/leak: `npm run test:leak` (tests/leak/vitest.config.ts).
    exclude: ["node_modules", ".next", "mcp", "tests/db/**", "tests/leak/**"],
  },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      // A test may load a server-only module without mocking the guard.
      "server-only": fileURLToPath(new URL("./tests/support/server-only.ts", import.meta.url)),
    },
  },
});
