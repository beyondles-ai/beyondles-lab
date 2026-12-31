# Open items

Checked on: 2026-12-28

What is deliberately not finished. Every entry says WHY, so the next person
can decide instead of guessing. Remove entries when done.

## In the template itself

- **Sign out needs the Suite's closed-pages release on `main`.** The person
  menu links to `<suite>/logout` and `<suite>/accounts`, which the Suite has
  on `develop` only (2026-10-13). Release this template to `main` only after
  or together with that Suite release (docs/FRAME.md, section 3a). Remove
  this entry once the Suite on `main` has `/logout`.

- **The memory door waits for The Brain's memory routes (card #377).** The
  client, the wrapper, the forgets and the contract edge are in place, but
  `POST /api/memory/*` is not on The Brain's `develop` yet (2026-10-14). Until
  it is, a configured `BRAIN_API_URL` makes every forget a `failed` item
  (404, `BRAIN_NOT_FOUND`) and the `brain-memory-recall` edge red. Leave
  `BRAIN_API_URL` empty on a Lab's servers until The Brain ships the routes.
  That is for a Lab that has never written. A type that never wrote says so
  with `neverWrote` (docs/FRAME.md 4a). A Lab that has written once must not
  empty the address: its marks and deletions then stay open.
- **The knowledge-flow switch is The Brain's job (contract 24z.22 t).** The
  Brain enforces the switch of Organisation settings > Knowledge flow itself,
  for every product: it asks the platform
  (`GET /api/access/orgs/:orgId/knowledge-flow/:productKey`, caller `brain`
  only). No Lab asks before `remember` and no Lab builds a check of its own.
  Nothing in this repository shows that The Brain does it already.
- **The Brain must know the Lab's key as a source.** The source of every
  entry is `LAB_KEY`; The Brain accepts registry keys only. A new Lab is
  registered in the platform registry before its first write.
- **Retention periods are placeholders.** `RETENTION_NOTES_DAYS` defaults to
  365 for the example table. The period is the customer's decision; a Lab
  keeps this entry until the customer signed its periods off.
- **Contract check secrets, per Lab.** `.github/workflows/contract-check.yml`
  lists them. The job does not run in the template repo itself (no staging Lab
  there); a Lab created from the template sets them for its own staging, until
  then its daily run is red on purpose. The `door-media-route` edge asks the
  door for its image routing (free); a real generation would cost money daily.

- **A worker key is not re-checked when its maker only loses a role.** It
  asks the platform nothing per request, on purpose. It stops when its maker
  leaves (unless he is an admin of the organisation) and is revoked when he is
  deleted (docs/FRAME.md 5.4). A product admin who only loses that role keeps
  the key running until somebody revokes it in the Lab's settings. Keys from
  before the maker was stored stop for nobody. Smallest fix: a periodic check
  of each maker's role.
- **The shared check runs at a commit, not at a tag (#453).**
  The shared code comes from the frozen copy of `beyondles-shared` 1.19.0, a
  reviewed commit without a release tag. `.github/workflows/ci.yml` names it in
  full, and `scripts/support/doors-pins.json` allows exactly this one. Until that
  commit is on GitHub the check cannot run there. When the tag exists: `ci.yml`
  to `@v1.19.0`, and the digest table generated again without `--unreleased`
  (docs/FRAME.md, 5.3).
- **Two old access columns are still in the template.** `visibility` and
  `collectionId` stay beside the access lists until the last step of the move
  removes them everywhere (`docs/ACCESS-LISTS.md`). Nothing is decided by
  them; the migration of the data reads them.
- **E2E tests.** Unit tests only: the template has no end-to-end job and no
  click test on staging, and nothing in BUILDING or FRAME promises one. An
  automated click test on staging needs a test sign-in that is still an
  open decision. LeadLab's Playwright setup (`tests/e2e`,
  `.github/workflows/e2e.yml`) is the pattern for a Lab that adds one.
- **Stale organisation in the token.** Known platform-wide weakness: the
  organisation uuid is a snapshot of the login moment (see SIDE-PROJECTS.md,
  "Stale organisation"). Not fixable in a Lab.

- **Rate limit per process.** The in-memory store counts per container and
  starts from zero on restart (docs/FRAME.md 5.5). Enough for one container
  per environment; several replicas need `setRateLimitStore` with a shared
  store.
- **Narrowing an existing key.** Keys from before scopes keep `*` (full
  access). There is no "edit scopes" button: the owner creates a narrower key
  and revokes the old one. Add an edit action when Labs ask for it.
- **Screen through `/api/v1`.** The AdvisorLab style (docs/FRAME.md 5.7) needs
  a bridge that accepts the Suite cookie in `openMachineDoor`; not built.

- **Customer mail and data-subject erasure are helpers only.** The template
  sends no mail to the customer's own customers and stores no visitor data,
  so `src/lib/platform/customer-mail.ts` and `src/lib/subject-erasure.ts`
  have no caller, route, tool or screen here (docs/FRAME.md 9.3, 9.4). A Lab
  that needs them builds the function on all three doors with them;
  AdvisorLab is the worked example.
- **A deep health check needs a key.** `/api/health` checks the settings,
  not the platform, The Brain or the door, so a stale key still answers
  `ok`. A deep mode that calls all three must not be public (every hit would
  cost a call and invite load); it needs a key or a private route and a
  validate call at the platform. Not built.
- **Cron lines are written by hand.** Each scheduled job in `SCHEDULED_JOBS`
  needs its cron line on the host. Generating the lines from the list (and a
  test that the generated file is current) would remove a step that is
  forgotten; not built.
- **The shared notification route reads the request's own address.** The
  generated `src/lib/notifications/next/routes.ts` (module `notifications`)
  compares the `Origin` header with the request URL and the `Host` header
  for its same-origin check. Block 29 does not read generated shared code;
  the fix (compare with `NEXT_PUBLIC_APP_URL`) belongs in a shared release.

Deliberately missing doors are NOT listed here: they live in the functions
manifest and `docs/EXCLUSIONS.md`.

## In a Lab built from this template

- (add yours here, one line each: what, why not yet, who decides)
