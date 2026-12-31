-- Access lists (Dev #453, contract sections 2.2, 6.2, 6.3 and 18.1).
--
-- The lists that say who may see, use and change a thing get their tables, and
-- every note gets the fields the lists need. This migration only ADDS: the
-- code that ran before it keeps working on the new schema. Every new column
-- has a default or may be empty, and the owner check of a thing holds only for
-- rows somebody can see through a list ("accessKeys" is not empty).
--
-- Only the shared package (src/lib/platform-client/core/access-list) and the
-- migration script write these tables and fields. Partial indexes and checks
-- live here only: Prisma's schema cannot say them.
--
-- "visibility" and "collectionId" stay as they are. Later code neither reads
-- nor writes them; "visibility" already has a default (PRIVATE), so an insert
-- without it works.

CREATE TABLE access_entries (
  organisation_id text        NOT NULL,
  object_type     text        NOT NULL CHECK (object_type ~ '^[a-z_]{2,40}$'),
  object_id       text        NOT NULL CHECK (length(object_id) BETWEEN 1 AND 128),
  principal       text        NOT NULL,
  level           text        NOT NULL CHECK (level IN ('see','use','change')),
  granted_by      text,
  granted_at      timestamptz NOT NULL DEFAULT now(),
  origin          text        NOT NULL DEFAULT 'person' CHECK (origin IN ('person','migration','system')),
  PRIMARY KEY (organisation_id, object_type, object_id, principal),
  CONSTRAINT access_entries_public_level CHECK (principal <> 'public' OR level IN ('see','use')),
  CONSTRAINT access_entries_principal CHECK (
    principal = lower(principal) AND length(principal) <= 300 AND (
      principal = 'public'
      OR principal ~ '^(user|org|team|cap|runs):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      OR principal ~ '^key:[a-z0-9_-]{1,128}$'
      OR principal ~ '^svc:[a-z][a-z0-9_]{1,39}:[0-9a-f-]{36}$'
      OR principal ~ '^thing:[a-z][a-z0-9_]{1,39}/[a-z_]{2,40}/[a-z0-9_-]{1,128}$'
      OR principal ~ '^group:(team-managers|org-admins):[0-9a-f-]{36}$'
      OR principal ~ '^group:product-admins:[a-z][a-z0-9_]{1,39}:[0-9a-f-]{36}$'
      OR principal ~ '^group:[a-z][a-z0-9_]{1,39}:[a-z][a-z0-9-]{1,39}:[0-9a-f-]{36}(:[a-z0-9_-]{1,128})?$'
    )
  ),
  CONSTRAINT access_entries_org_lower CHECK (organisation_id = lower(organisation_id)),
  CONSTRAINT access_entries_granted_by_lower CHECK (granted_by = lower(granted_by))
);
CREATE INDEX access_entries_principal_idx ON access_entries (organisation_id, principal);

CREATE TABLE access_events (
  id              uuid        PRIMARY KEY,
  organisation_id text        NOT NULL,
  object_type     text        NOT NULL,
  object_id       text        NOT NULL,
  action          text        NOT NULL,
  actor_user_id   text,                        -- NULL = system
  via             jsonb,                         -- {"kind","id"} | {"cap":id} | {"svc":key} | null
  key_id          text,
  before          jsonb,
  after           jsonb,
  batch_id        uuid,                          -- the same for all events of one save
  created_at      timestamptz NOT NULL DEFAULT now(),
  attempts        integer     NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error      text,                          -- a code, never a message with content
  audit_done_at   timestamptz,
  notify_done_at  timestamptz,
  mirror_done_at  timestamptz,
  delivered_at    timestamptz,                   -- set when every required target is done
  CONSTRAINT access_events_org_lower CHECK (organisation_id = lower(organisation_id)),
  CONSTRAINT access_events_actor_user_id_lower CHECK (actor_user_id = lower(actor_user_id))
);
CREATE INDEX access_events_due_idx    ON access_events (next_attempt_at) WHERE delivered_at IS NULL;
CREATE INDEX access_events_object_idx ON access_events (organisation_id, object_type, object_id, created_at DESC);

CREATE TABLE access_consents (
  id              uuid        PRIMARY KEY,
  organisation_id text        NOT NULL,
  object_type     text        NOT NULL,          -- the USED thing, in this product
  object_id       text        NOT NULL,
  used_by         text        NOT NULL,          -- principal: thing:<key>/<type>/<id> or cap:<id>
  slot_or_kind    text        NOT NULL,          -- slot id, or 'entry' for a cap or thing entry
  scope           jsonb       NOT NULL DEFAULT '{}'::jsonb,
  circle          text[]      NOT NULL,          -- principals, sorted, for whom it is given or asked
  requested_level text        CHECK (requested_level IN ('see','use','change')),
  requested_by    text,                        -- NULL only for origin system and migration
  requested_at    timestamptz NOT NULL DEFAULT now(),
  given_by        text,
  given_at        timestamptz,                   -- NULL = still open
  origin          text        NOT NULL DEFAULT 'person' CHECK (origin IN ('person','system','migration')),
  ended_at        timestamptz,
  ended_by        text,
  end_reason      text        CHECK (end_reason IN ('owner','declined','unused','offboarded','replaced')),
  CONSTRAINT access_consents_person CHECK (origin <> 'person' OR requested_by IS NOT NULL),
  CONSTRAINT access_consents_org_lower CHECK (organisation_id = lower(organisation_id)),
  CONSTRAINT access_consents_requested_by_lower CHECK (requested_by = lower(requested_by)),
  CONSTRAINT access_consents_given_by_lower CHECK (given_by = lower(given_by)),
  CONSTRAINT access_consents_ended_by_lower CHECK (ended_by = lower(ended_by))
);
CREATE UNIQUE INDEX access_consents_open_idx ON access_consents
  (organisation_id, object_type, object_id, used_by, slot_or_kind)
  WHERE given_at IS NULL AND ended_at IS NULL;
CREATE UNIQUE INDEX access_consents_live_idx ON access_consents
  (organisation_id, object_type, object_id, used_by, slot_or_kind)
  WHERE given_at IS NOT NULL AND ended_at IS NULL;
CREATE INDEX access_consents_used_by_idx ON access_consents (organisation_id, used_by) WHERE ended_at IS NULL;

-- A person removed an entry the product maintains itself: the product may not bring it back.
CREATE TABLE access_blocked (
  organisation_id text        NOT NULL,
  object_type     text        NOT NULL,
  object_id       text        NOT NULL,
  principal       text        NOT NULL,
  blocked_by      text,
  blocked_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organisation_id, object_type, object_id, principal),
  CONSTRAINT access_blocked_principal CHECK (
    principal = lower(principal) AND length(principal) <= 300 AND (
      principal = 'public'
      OR principal ~ '^(user|org|team|cap|runs):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      OR principal ~ '^key:[a-z0-9_-]{1,128}$'
      OR principal ~ '^svc:[a-z][a-z0-9_]{1,39}:[0-9a-f-]{36}$'
      OR principal ~ '^thing:[a-z][a-z0-9_]{1,39}/[a-z_]{2,40}/[a-z0-9_-]{1,128}$'
      OR principal ~ '^group:(team-managers|org-admins):[0-9a-f-]{36}$'
      OR principal ~ '^group:product-admins:[a-z][a-z0-9_]{1,39}:[0-9a-f-]{36}$'
      OR principal ~ '^group:[a-z][a-z0-9_]{1,39}:[a-z][a-z0-9-]{1,39}:[0-9a-f-]{36}(:[a-z0-9_-]{1,128})?$'
    )
  ),
  CONSTRAINT access_blocked_org_lower CHECK (organisation_id = lower(organisation_id)),
  CONSTRAINT access_blocked_blocked_by_lower CHECK (blocked_by = lower(blocked_by))
);

-- A new or raised entry on a USING thing that waits for the consent of others. It gives nothing.
CREATE TABLE access_pending_entries (
  organisation_id text        NOT NULL,
  object_type     text        NOT NULL,
  object_id       text        NOT NULL,
  principal       text        NOT NULL,
  level           text        NOT NULL CHECK (level IN ('see','use','change')),
  asked_by        text        NOT NULL,
  asked_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organisation_id, object_type, object_id, principal),
  CONSTRAINT access_pending_entries_principal CHECK (
    principal = lower(principal) AND length(principal) <= 300 AND (
      principal = 'public'
      OR principal ~ '^(user|org|team|cap|runs):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      OR principal ~ '^key:[a-z0-9_-]{1,128}$'
      OR principal ~ '^svc:[a-z][a-z0-9_]{1,39}:[0-9a-f-]{36}$'
      OR principal ~ '^thing:[a-z][a-z0-9_]{1,39}/[a-z_]{2,40}/[a-z0-9_-]{1,128}$'
      OR principal ~ '^group:(team-managers|org-admins):[0-9a-f-]{36}$'
      OR principal ~ '^group:product-admins:[a-z][a-z0-9_]{1,39}:[0-9a-f-]{36}$'
      OR principal ~ '^group:[a-z][a-z0-9_]{1,39}:[a-z][a-z0-9-]{1,39}:[0-9a-f-]{36}(:[a-z0-9_-]{1,128})?$'
    )
  ),
  CONSTRAINT access_pending_entries_org_lower CHECK (organisation_id = lower(organisation_id)),
  CONSTRAINT access_pending_entries_asked_by_lower CHECK (asked_by = lower(asked_by))
);

CREATE TABLE access_offboarding_items (
  case_id         uuid        NOT NULL,
  organisation_id text        NOT NULL,
  user_id         text        NOT NULL,
  object_type     text        NOT NULL,
  object_id       text        NOT NULL,
  item_group      text        NOT NULL CHECK (item_group IN ('shared','private','unknown','keep')),
  access_version  integer     NOT NULL,          -- version at the inventory
  state           text        NOT NULL DEFAULT 'listed'
                              CHECK (state IN ('listed','transferred','locked','kept','changed','reinstated','purged')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (case_id, object_type, object_id),
  CONSTRAINT access_offboarding_items_org_lower CHECK (organisation_id = lower(organisation_id)),
  CONSTRAINT access_offboarding_items_user_id_lower CHECK (user_id = lower(user_id))
);
CREATE INDEX access_offboarding_person_idx ON access_offboarding_items (organisation_id, user_id);

CREATE TABLE access_migration (
  organisation_id text        PRIMARY KEY,
  export_checksum text        NOT NULL,
  started_at      timestamptz NOT NULL DEFAULT now(),
  completed_at    timestamptz,
  report          jsonb       NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT access_migration_org_lower CHECK (organisation_id = lower(organisation_id))
);

-- The fields on a note. "ownerUserId" may be empty from here on: a note a
-- machine made belongs to a place ("managedBy"), not to a person.
ALTER TABLE "notes"
  ADD COLUMN "managedBy"      text,
  ADD COLUMN "createdBy"      text,
  ADD COLUMN "inherits"       boolean     NOT NULL DEFAULT false,
  ADD COLUMN "accessVersion"  integer     NOT NULL DEFAULT 1,
  ADD COLUMN "firstSharedAt"  timestamptz,
  ADD COLUMN "privateHistory" text        NOT NULL DEFAULT 'known' CHECK ("privateHistory" IN ('known','unknown')),
  ADD COLUMN "deletedAt"      timestamptz,
  ADD COLUMN "deletedBy"      text,
  ADD COLUMN "lockedAt"       timestamptz,
  ADD COLUMN "purgeAfter"     timestamptz,
  ADD COLUMN "accessKeys"     text[]      NOT NULL DEFAULT '{}';
ALTER TABLE "notes" ALTER COLUMN "ownerUserId" DROP NOT NULL;

ALTER TABLE "notes" ADD CONSTRAINT "notes_one_owner"
  CHECK (cardinality("accessKeys") = 0 OR ("ownerUserId" IS NOT NULL) <> ("managedBy" IS NOT NULL));
ALTER TABLE "notes" ADD CONSTRAINT "notes_managed_by_group"
  CHECK ("managedBy" IS NULL OR "managedBy" ~ '^group:');

CREATE INDEX "notes_accessKeys_idx" ON "notes" USING gin ("accessKeys");
CREATE INDEX "notes_live_idx"       ON "notes" ("organisationId", "createdAt" DESC)
  WHERE "deletedAt" IS NULL AND "lockedAt" IS NULL;
CREATE INDEX "notes_purge_idx"      ON "notes" ("purgeAfter") WHERE "purgeAfter" IS NOT NULL;

-- The worked example of a CONTAINED thing: a section takes the list of its
-- note ("inherits") until somebody gives it a list of its own.
CREATE TABLE "note_sections" (
  "id"             text         NOT NULL,
  "organisationId" text         NOT NULL,
  "noteId"         text         NOT NULL,
  "title"          text         NOT NULL,
  "body"           text         NOT NULL DEFAULT '',
  "redactedAt"     timestamp(3),
  "createdAt"      timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"      timestamp(3) NOT NULL,
  "ownerUserId"    text,
  "managedBy"      text,
  "createdBy"      text,
  "inherits"       boolean      NOT NULL DEFAULT true,
  "accessVersion"  integer      NOT NULL DEFAULT 1,
  "firstSharedAt"  timestamptz,
  "privateHistory" text         NOT NULL DEFAULT 'known' CHECK ("privateHistory" IN ('known','unknown')),
  "deletedAt"      timestamptz,
  "deletedBy"      text,
  "lockedAt"       timestamptz,
  "purgeAfter"     timestamptz,
  "accessKeys"     text[]       NOT NULL DEFAULT '{}',

  CONSTRAINT "note_sections_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "note_sections_organisationId_fkey" FOREIGN KEY ("organisationId")
    REFERENCES "organisations"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "note_sections_noteId_fkey" FOREIGN KEY ("noteId")
    REFERENCES "notes"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "note_sections_one_owner" CHECK (
    cardinality("accessKeys") = 0
    OR ("ownerUserId" IS NOT NULL) <> ("managedBy" IS NOT NULL)
    OR ("ownerUserId" IS NULL AND "managedBy" IS NULL AND "inherits" AND "noteId" IS NOT NULL)
  ),
  CONSTRAINT "note_sections_managed_by_group" CHECK ("managedBy" IS NULL OR "managedBy" ~ '^group:')
);
CREATE INDEX "note_sections_noteId_createdAt_idx" ON "note_sections" ("noteId", "createdAt");
CREATE INDEX "note_sections_accessKeys_idx" ON "note_sections" USING gin ("accessKeys");
CREATE INDEX "note_sections_live_idx"       ON "note_sections" ("organisationId", "createdAt" DESC)
  WHERE "deletedAt" IS NULL AND "lockedAt" IS NULL;
CREATE INDEX "note_sections_purge_idx"      ON "note_sections" ("purgeAfter") WHERE "purgeAfter" IS NOT NULL;

-- Redaction (migration 0003), now for both tables. It refuses exactly three
-- things on a redacted row: a new title, a new body and taking the redaction
-- back. Everything else may still be written, above all the access fields: a
-- redacted note is handed over, trashed, locked and purged like any other.
CREATE OR REPLACE FUNCTION notes_keep_redaction() RETURNS trigger AS $$
BEGIN
  IF OLD."redactedAt" IS NOT NULL
     AND (NEW."redactedAt" IS NULL
       OR NEW."title" IS DISTINCT FROM OLD."title"
       OR NEW."body" IS DISTINCT FROM OLD."body") THEN
    RAISE EXCEPTION 'row % of % is redacted; personal columns cannot be written back', OLD."id", TG_TABLE_NAME
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER note_sections_keep_redaction
  BEFORE UPDATE ON "note_sections"
  FOR EACH ROW EXECUTE FUNCTION notes_keep_redaction();

-- A key whose maker is being offboarded: frozen, not revoked. It comes back
-- when the person does (18.1).
ALTER TABLE "api_keys" ADD COLUMN "frozenAt" timestamptz;
