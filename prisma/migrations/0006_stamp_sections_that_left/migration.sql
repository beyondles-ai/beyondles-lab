-- Sections that left a note before the shared package stamped them itself
-- (Dev #453, contract 24u.2, HOST-CONTRACT 9.6).
--
-- "firstSharedAt" of a section says whether anybody but its owner ever saw it,
-- and what nobody else ever saw is erased with its owner. While a section
-- follows its note, the note answers that. The shared package stamps a section
-- when it leaves such a note; a section that left earlier has no stamp. This
-- finds them once, in the protocol of the lists (kept for 90 days): a move
-- names the note it left ("parentId"), a list of its own means the note it
-- still lies in.
--
-- In doubt it stamps: then the section goes to the successor and is not
-- erased. A note it left that is erased since can say nothing any more, so
-- that is a doubt as well. It changes no other field, a second run finds nothing, and on a Lab
-- that has no such section it does nothing.
UPDATE "note_sections" AS s
   SET "firstSharedAt" = found."leftAt"
  FROM (
    SELECT part."id", min(e.created_at) AS "leftAt"
      FROM access_events AS e
      JOIN "note_sections" AS part
        ON part."id" = e.object_id AND lower(part."organisationId") = e.organisation_id
      LEFT JOIN "notes" AS around
        ON around."organisationId" = part."organisationId"
       AND around."id" = CASE
             WHEN e.before ? 'parentId' THEN e.before ->> 'parentId'
             WHEN e.before ->> 'inherits' = 'true' AND e.after ->> 'inherits' = 'false' THEN part."noteId"
           END
     WHERE e.action = 'access.inheritance_changed'
       AND e.object_type = 'note_section'
       AND part."firstSharedAt" IS NULL
       AND (
         e.before ? 'parentId'
         OR (e.before ->> 'inherits' = 'true' AND e.after ->> 'inherits' = 'false')
       )
       AND (
         around."id" IS NULL
         OR around."firstSharedAt" IS NOT NULL
         OR around."visibility" <> 'PRIVATE'
         OR lower(around."ownerUserId") IS DISTINCT FROM lower(part."ownerUserId")
         OR around."managedBy" IS DISTINCT FROM part."managedBy"
       )
     GROUP BY part."id"
  ) AS found
 WHERE s."id" = found."id" AND s."firstSharedAt" IS NULL;
