/**
 * The database of the tests in tests/db. Locally without TEST_DATABASE_URL
 * they are skipped (`npm run test:db` stays usable offline). In CI
 * (`CI=true`) a missing variable throws: a database test that silently skips
 * in the one job that has a database proves nothing and looks green.
 */
export function testDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const url = env.TEST_DATABASE_URL?.trim() || undefined;
  if (!url && env.CI === "true") {
    throw new Error(
      "TEST_DATABASE_URL is not set, but CI=true: the database tests must run against a real database in CI, never skip.",
    );
  }
  return url;
}
