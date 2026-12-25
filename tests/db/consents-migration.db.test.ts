import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { testDatabaseUrl } from "./database-url";

/**
 * Migration 0005 on the database of a Lab that runs already: the schema as 0001
 * to 0004 left it, with consents in it (contract 24k.5 and 24l.1). It is applied
 * twice. A schema of its own, so the database of the other tests stays as it is.
 */
const url = testDatabaseUrl();

const FOLDER = path.resolve(__dirname, "../../prisma/migrations");
const NAME = "0005_consents_nobody_asked";
const sqlOf = (name: string) =>
  readFileSync(path.join(FOLDER, name, "migration.sql"), "utf8");
const before = readdirSync(FOLDER, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && entry.name < NAME)
  .map((entry) => entry.name)
  .sort();

const ORG = randomUUID();
const OWNER = randomUUID();
const ASKER = randomUUID();
const CAPABILITY = `cap:${randomUUID()}`;

interface Consent {
  id?: string;
  slot?: string;
  object?: string;
  origin?: string;
  requestedBy?: string | null;
  givenBy?: string | null;
  given?: boolean;
  ended?: boolean;
}

describe.skipIf(!url)("migration 0005 on a database with consents", () => {
  const client = new Client({ connectionString: url });
  const schema = `consents_${randomUUID().replaceAll("-", "")}`;

  const put = (consent: Consent) =>
    client.query(
      `INSERT INTO access_consents (id, organisation_id, object_type, object_id, used_by, slot_or_kind, circle, origin,
         requested_by, given_by, given_at, ended_at, scope)
       VALUES ($1, $2, 'note', $3, $4, $5, $6, $7, $8, $9, $10, $11, '{"read":true}')`,
      [
        consent.id ?? randomUUID(),
        ORG,
        consent.object ?? "n1",
        CAPABILITY,
        consent.slot ?? "source",
        [`user:${ASKER}`],
        consent.origin ?? "person",
        consent.requestedBy === undefined ? ASKER : consent.requestedBy,
        consent.givenBy ?? null,
        consent.given ? new Date("2026-12-20T10:00:00Z") : null,
        consent.ended ? new Date("2026-12-21T10:00:00Z") : null,
      ],
    );
  const nobodyAsked = (consent: Consent = {}) =>
    put({ origin: "nobody_asked", requestedBy: null, ...consent });
  const all = async () =>
    (await client.query(`SELECT * FROM access_consents ORDER BY id`)).rows;
  /** Checks and indexes of the table, as Postgres prints them. */
  const shape = async () => {
    const { rows } = await client.query<{ name: string; text: string }>(
      `SELECT conname AS name, pg_get_constraintdef(oid) AS text FROM pg_constraint WHERE conrelid = 'access_consents'::regclass
       UNION ALL SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'access_consents'
       ORDER BY 1, 2`,
    );
    return rows;
  };

  let old: Awaited<ReturnType<typeof all>>;
  let once: Awaited<ReturnType<typeof shape>>;

  beforeAll(async () => {
    await client.connect();
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET search_path TO ${schema}`);
    for (const name of before) await client.query(sqlOf(name));
    // One in every state a Lab can hold today.
    await put({ slot: "open" });
    await put({ slot: "given", givenBy: OWNER, given: true });
    await put({ slot: "both", givenBy: OWNER, given: true });
    await put({ slot: "both" });
    await put({ slot: "declined", ended: true });
    await put({ slot: "ended", givenBy: OWNER, given: true, ended: true });
    await put({
      slot: "moved",
      origin: "migration",
      requestedBy: null,
      given: true,
    });
    await put({ slot: "machine", origin: "system", requestedBy: null });
    await put({ slot: "entry" });
    // What the state before does not know: this is why the migration comes before the code.
    await expect(nobodyAsked()).rejects.toMatchObject({
      constraint: "access_consents_origin_check",
    });
    old = await all();
    await client.query(sqlOf(NAME));
    once = await shape();
  });
  afterAll(async () => {
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await client.end();
  });

  it("leaves every consent as it was", async () => {
    expect(old).toHaveLength(9);
    expect(await all()).toEqual(old);
  });

  it("changes nothing when it is applied again, also with the new rows in the table", async () => {
    const id = randomUUID();
    await nobodyAsked({ id, slot: "again" });
    await client.query(sqlOf(NAME));
    await client.query(sqlOf(NAME));
    expect(await shape()).toEqual(once);
    expect((await all()).map((row) => row.id)).toEqual(
      [...old.map((row) => row.id), id].sort(),
    );
    await client.query(`DELETE FROM access_consents WHERE id = $1`, [id]);
  });

  it("keeps one row 'nobody had to be asked' for a slot, beside the question to the owner and his yes", async () => {
    await nobodyAsked({ slot: "both" });
    await expect(nobodyAsked({ slot: "both" })).rejects.toMatchObject({
      constraint: "access_consents_nobody_asked_idx",
    });
    await nobodyAsked({ slot: "both", object: "n2" });
    // An ended one makes room for the next.
    await client.query(
      `UPDATE access_consents SET ended_at = now(), end_reason = 'unused' WHERE origin = 'nobody_asked' AND object_id = 'n2'`,
    );
    await nobodyAsked({ slot: "both", object: "n2" });
  });

  it("refuses such a row that looks like a consent, and one for an entry", async () => {
    for (const wrong of [
      { slot: "entry" },
      { requestedBy: ASKER },
      { givenBy: OWNER },
      { given: true },
    ])
      await expect(
        nobodyAsked({ object: "n3", ...wrong }),
        JSON.stringify(wrong),
      ).rejects.toMatchObject({ constraint: "access_consents_nobody_asked" });
    await expect(
      put({ origin: "somebody", object: "n3" }),
    ).rejects.toMatchObject({ constraint: "access_consents_origin_check" });
  });

  it("still refuses a second open question and a second yes for one slot", async () => {
    await expect(put({ slot: "open" })).rejects.toMatchObject({
      constraint: "access_consents_open_idx",
    });
    await expect(
      put({ slot: "given", givenBy: OWNER, given: true }),
    ).rejects.toMatchObject({ constraint: "access_consents_live_idx" });
  });
});
