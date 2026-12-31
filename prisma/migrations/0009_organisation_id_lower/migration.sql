-- One spelling for the id of an organisation: lower case (Dev #453).
--
-- The access lists compare the id exactly. A thing of an organisation stored in
-- capital letters could not be handed over, and its owner could not be erased.
-- The code brings the id into lower case where it comes in
-- (src/lib/organisation-id.ts), and this rule keeps the database to it. The tables
-- of a Lab that point at "organisations" follow through their foreign key.
--
-- An organisation in another spelling STOPS this migration, and nothing changes. It
-- is never rewritten here: a Lab may have put the id into the path of a file or into
-- a seal, and the new code would open a second, empty organisation beside the old one.
-- Before the release: SELECT count(*) FROM organisations WHERE id <> lower(id);
-- What to do when it is not 0: docs/ACCESS-LISTS.md, "One spelling of the
-- organisation".
--
-- Only adds a rule, so the code of before goes on working. May be applied again.
DO $$
DECLARE
  other_spelling integer;
BEGIN
  SELECT count(*) INTO other_spelling FROM organisations WHERE id <> lower(id);
  IF other_spelling > 0 THEN
    RAISE EXCEPTION '% organisation(s) have an id that is not in lower case. Nothing was changed. See docs/ACCESS-LISTS.md, "One spelling of the organisation".', other_spelling;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'organisations_id_lower' AND conrelid = 'organisations'::regclass
  ) THEN
    ALTER TABLE organisations ADD CONSTRAINT organisations_id_lower CHECK (id = lower(id));
  END IF;
END $$;
