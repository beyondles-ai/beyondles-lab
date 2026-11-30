# Open items

Checked on: 2026-12-01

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
- **The knowledge-flow switch is not read yet.** platform-api reports
  `product.knowledgeFlow.write` (Organisation settings > Knowledge flow,
  platform-api migration 027); the shared platform client does not carry
  the field yet. A Lab that writes must check it before `remember` once the
  client has it.
- **A failed forget after a Lab's own delete is only logged.** `deleteNote`
  and `expireNotes` never fail because of The Brain and wait for it at most
  the client's time limit (10 s; a bulk forget stops sending after the first
  sign that The Brain is down or misconfigured). When it is down, the entry
  stays there and a log line names the ids. The template writes nothing, so
  nothing stays. A Lab that writes adds a retry through its own queue (the
  same queue its `remember` jobs use).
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

- **Worker keys are never re-checked.** They skip the platform on purpose
  (no person behind them). A product admin who is later demoted keeps the
  worker key they minted until someone revokes it in the Lab's settings.
  Smallest fix: a periodic organisation-level check, or revoke all worker
  keys when the platform reports the organisation lost the product.
- **Only the unit tests cover the frame.** No tests reach the route
  handlers themselves (export route, v1 routes, middleware) or the
  platform-context parsing with a fake platform. A manual run on a host
  covered them once; a Lab that changes them needs its own tests.

- **Collections in the UI.** The access rules understand `COLLECTION`
  visibility (platform collections). The example form uses the shared
  `VisibilityPicker` but passes no collections, because the note input
  schema stores `private` and `organisation` only, so the "A collection" row
  is shown as not available. A Lab that shares by collection passes
  `access.collections` to `NoteVisibilityField` and extends the input schema
  (with a check that the person is in that collection).
- **Individual grants (share dialog).** The share blocks
  (`src/components/share`, generated from `beyondles-ai/beyondles-shared`)
  include `ShareDialog`, but the example does not use it: there is no
  `/api/share/<type>/<id>` route. Reading grants works (`grantedLevels` from
  the platform). Writing them (`PUT/DELETE /api/access/objects/...`) is not
  in the template; copy LeadLab's `src/lib/platform/protocol.ts` and its
  share route when a Lab needs the dialog.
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
- **Extension points for public paths and error codes.** A Lab adds its own
  public paths in `src/middleware.ts` and its own error codes in
  `src/lib/api-errors.ts`. Until both have a separate file a Lab fills (open
  template PR #37 does it for the public paths; the error codes have none
  yet), these two frame files are reviewed instead of checked byte for byte
  (block 18).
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
