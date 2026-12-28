-- What a mark says to The Brain (Dev #453, contract 24z.23 and 24z.26).
--
-- "forget_reason" is the word a deletion sends with this mark; "narrow_state"
-- is set while a circle that got smaller is not through: 'taken_away' (the old
-- circle is gone, the new one is not written) or 'readers_pending'. No column
-- holds a person or a text.
--
-- Only adds columns, one with a default, so the code of before goes on writing
-- marks. May be applied again.
ALTER TABLE brain_marks ADD COLUMN IF NOT EXISTS forget_reason text NOT NULL DEFAULT 'source_forbids';
ALTER TABLE brain_marks ADD COLUMN IF NOT EXISTS narrow_state text;
