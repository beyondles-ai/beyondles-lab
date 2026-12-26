# Retention

<!-- GENERATED from src/server/retention/registry.ts by `npm run docs:retention`. Do not edit by hand: tests/unit/retention.test.ts fails when a registry line is missing. -->

Periods are the defaults; the setting named in the
registry overrides them per environment. The periods are a customer
decision: until the customer signs them off they stay in docs/OFFEN.md.

## Privacy-note lines

- Notes (title, body): kept 365 days after creation, then the personal content is erased for good.
- Note sections (title, body): kept 365 days after creation, then the personal content is erased for good.

## Settings

- `RETENTION_NOTES_DAYS` (days, default 365) for `notes`
- `RETENTION_NOTES_DAYS` (days, default 365) for `note_sections`

## Tenant tables without personal data

- `organisations`: Mirror of the Suite organisation: id, slug, name of a company.
- `api_keys`: Key hash, scopes and the Suite user id of the creator; deleted with the person (platform-delete-member).
- `access_entries`: Who may see or change a thing, by id; entries of a person go with the person (platform-delete-member).
- `access_events`: What happened to a list, by id, never a title; the actor is anonymised with the person (platform-delete-member).
- `access_consents`: Agreements between owners, by id; anonymised with the person (platform-delete-member).
- `access_blocked`: Marks that an entry may not come back, by id; removed with the person (platform-delete-member).
- `access_pending_entries`: Entries that wait for a consent, by id; removed with the person (platform-delete-member).
- `access_offboarding_items`: What an offboarding case listed, by id; removed with the person (platform-delete-member).
- `access_migration`: One row per organisation about its move to the access lists: counts, ids and times.

## Tenant tables that only hold open work

- `brain_marks`: What The Brain still has to forget or to be told anew, by id and address, never a title or a text; a row goes as soon as The Brain has done it, and all of them with the organisation (platform-delete), except that one row with nothing but its id may stay a few minutes while a request is on its way.

## Backups

Every production deploy writes a pre-deploy safety dump of the whole database (all tenants) before the
migration (`ops/deploy/production-deploy.sh`). Tenant and member deletion and the retention job erase the
live database only; a deleted or redacted row stays in these dumps until the dump itself is deleted.

- `PRE_DEPLOY_DUMP_MAX_DAYS` (days, default 7): a pre-deploy dump is deleted at the first check after it is older than this. Checks run at every deploy and daily (the server guard `pre-deploy-dump.sh sweep`), so no dump is older than 8 days. At most 5 are kept.
- The dumps are stored encrypted only (`.dump.age`, age with the public recipient of the server backups; the server cannot read them, and without encryption the deploy stops before the migration). Nothing is readable for other users of the host: the folder is 700 and the dumps are 600. The deploy does not write them itself, it calls the shared script `/opt/scripts/pre-deploy-dump.sh` (maintained centrally by Beyondles).
- Privacy-note line: Deleted data and erased personal content can remain in internal safety backups for at most 8 days: a backup is deleted once it is older than 7 days, checked daily.
