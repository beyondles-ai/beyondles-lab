-- The row "nobody had to be asked" (Dev #453, contract 24k.5 and 24l.1).
--
-- A thing is built into a place of another one, and everybody who may use the
-- place may use the thing already. Then nobody is asked, and this row keeps
-- that fact with the circle it was true for. It is no consent of anybody: it
-- names nobody who asked or agreed, and it never stands for an entry.
--
-- Runs BEFORE the code that writes such rows: without it asking and
-- registering fail. No column is new and no row changes, so the code of before
-- goes on working on it. May be applied again.

ALTER TABLE access_consents DROP CONSTRAINT IF EXISTS access_consents_origin_check;
ALTER TABLE access_consents ADD CONSTRAINT access_consents_origin_check
  CHECK (origin IN ('person','system','migration','nobody_asked'));

ALTER TABLE access_consents DROP CONSTRAINT IF EXISTS access_consents_nobody_asked;
ALTER TABLE access_consents ADD CONSTRAINT access_consents_nobody_asked
  CHECK (origin <> 'nobody_asked' OR (
    slot_or_kind <> 'entry' AND requested_by IS NULL AND given_by IS NULL AND given_at IS NULL));

-- Such a row has no "given_at", but it is no open question.
DROP INDEX IF EXISTS access_consents_open_idx;
CREATE UNIQUE INDEX access_consents_open_idx ON access_consents
  (organisation_id, object_type, object_id, used_by, slot_or_kind)
  WHERE given_at IS NULL AND ended_at IS NULL AND origin <> 'nobody_asked';

DROP INDEX IF EXISTS access_consents_nobody_asked_idx;
CREATE UNIQUE INDEX access_consents_nobody_asked_idx ON access_consents
  (organisation_id, object_type, object_id, used_by, slot_or_kind)
  WHERE origin = 'nobody_asked' AND ended_at IS NULL;
