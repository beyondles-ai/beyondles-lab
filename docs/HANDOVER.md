# Handover

Checked on: 2026-11-30

Copy this file into the handover of a Lab (one per handover, dated) and fill
in every section. The reviewer starts at **Not tested**. No passwords, keys
or tokens in this file or anywhere in the handover: name the Bitwarden item
instead.

## What was built

- One line per function (screen, `/api/v1`, MCP tool); link the manifest.

## How to run it locally

- The one command that starts the Lab with a seeded test user, and what it
  starts or fakes (Suite login, platform door, Brain).

## Accounts on staging

- Two test accounts (owner, member), by Bitwarden item name.

## Scheduled jobs and alerts

- Every job from `src/server/jobs/heartbeat.ts` with its cron line, window, interval and level.
- That each job's check (`<lab>.job.<name>`) shows up at the reporting desk
  (`GET /api/v1/ops/checks`) after its first run, and every other mandatory
  check of docs/FRAME.md 7b.

## Retention

- Periods signed off by the customer (or "not yet", then in docs/OFFEN.md).
- Whether a first real run was done, with which `RETENTION_MAX_SHARE`.

## What the customer sees

- The screen checklist of `docs/BUILDING.md` (docs/FRAME.md, section 9),
  item by item: done, or why not. Every warning of `check:frame` block 15
  with your decision (fixed, or why the name or text is right).
- Usage: the start-page tile only, and which roles saw it on staging.
- Mail to the customer's customers, data-subject erasure, knowledge in The
  Brain: built (with the function ids) or "the Lab has none".

## Notifications for members

- Every type of `src/lib/notification-types.ts` with its event site (file and
  line of the `notify()` call), its recipient, and its default (bell only,
  unless it was an e-mail before and is on the platform's list).
- That every call carries a `dedupeKey` built from ids, both languages, and
  that a failed call never breaks the action (the retry of a job stays).
- That the Lab has no mail, ntfy, web push, bell or notification settings of
  its own for members, or the written reason (docs/OFFEN.md). A Lab without an
  internal member event says so here and has removed the placeholder.
- Seen on staging: the bell in the topbar shows an item sent by the Lab, and
  the Suite profile area "Notifications" lists the Lab's types.

## Checks that ran

- `npm run check:frame`, CI run link, contract check run link, simulation
  score (`npm run simulate`, docs/SIMULATION.md) with the failing cases.

## Not tested

One line per thing that was NOT tried, and why. Be specific: "uploads over
10 MB", "answer quality on the production model", "the member role",
"load beyond one user". An empty section is a claim that everything was
tested; the reviewer will check that claim first.

- 

## Open items

- Link to docs/OFFEN.md (the only open-items file).
