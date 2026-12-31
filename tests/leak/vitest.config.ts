import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

/**
 * The leak suite (`npm run test:leak`): every function of the manifest, asked
 * by every kind of caller for a thing in every state, on a REAL, migrated
 * Postgres named by TEST_DATABASE_URL whose name contains "_h1" (the kit
 * refuses every other one). In CI a missing variable is a failure.
 */
export default defineConfig({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  test: {
    environment: "node",
    globals: true,
    fileParallelism: false,
    include: ["tests/leak/**/*.{test,spec}.ts"],
    exclude: ["node_modules", ".next", "mcp"],
  },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("../../src", import.meta.url)),
      "server-only": fileURLToPath(
        new URL("../support/server-only.ts", import.meta.url),
      ),
    },
  },
});
