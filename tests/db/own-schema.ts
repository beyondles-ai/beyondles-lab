import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { Client } from "pg";

const FOLDER = path.resolve(__dirname, "../../prisma/migrations");

export const migrationSql = (name: string): string =>
  readFileSync(path.join(FOLDER, name, "migration.sql"), "utf8");

/**
 * The database of a Lab as it was right before one migration: a schema of its
 * own with every earlier migration applied. A test fills it, applies the
 * migration as often as it likes, and the tables of the other tests stay as
 * they are.
 */
export async function schemaBefore(
  url: string,
  migration: string,
): Promise<{ client: Client; close: () => Promise<void> }> {
  const client = new Client({ connectionString: url });
  const schema = `before_${randomUUID().replaceAll("-", "")}`;
  await client.connect();
  await client.query(`CREATE SCHEMA ${schema}`);
  await client.query(`SET search_path TO ${schema}`);
  const earlier = readdirSync(FOLDER, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name < migration)
    .map((entry) => entry.name)
    .sort();
  for (const name of earlier) await client.query(migrationSql(name));
  return {
    client,
    close: async () => {
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await client.end();
    },
  };
}
