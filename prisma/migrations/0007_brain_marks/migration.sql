-- What The Brain still has to forget or to be told anew (Dev #453, contract
-- 24y.6, HOST-CONTRACT 9.6).
--
-- A change of a list, an owner, the trash or the content sets a mark here in
-- its own transaction. A run after the commit, and one every night, forgets the
-- addresses and writes again for the circle of now (src/lib/access/brain-follow.ts).
-- "generation" goes up with every change, "lease_token" says which run works on
-- the mark. A row holds ids and addresses, never a title or a text, and its rows
-- are no part of the tenant export: they name hidden things.
--
-- Only adds a table, so the code of before goes on working. May be applied again.
CREATE TABLE IF NOT EXISTS brain_marks (
  organisation_id text        NOT NULL,
  object_type     text        NOT NULL,
  object_id       text        NOT NULL,
  source_refs     text[]      NOT NULL DEFAULT '{}',
  generation      bigint      NOT NULL DEFAULT 1,
  attempts        integer     NOT NULL DEFAULT 0,
  next_try_at     timestamptz NOT NULL DEFAULT now(),
  lease_token     uuid,
  leased_until    timestamptz,
  parked_reason   text,
  PRIMARY KEY (organisation_id, object_type, object_id),
  CONSTRAINT brain_marks_org_lower CHECK (organisation_id = lower(organisation_id))
);
CREATE INDEX IF NOT EXISTS brain_marks_due_idx ON brain_marks (next_try_at);
