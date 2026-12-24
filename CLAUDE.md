# Building a Beyondles Lab — instructions for Claude Code

You are working inside a repository created from the Beyondles Lab template
(`beyondles-ai/beyondles-lab`). A Lab is a standalone web tool that runs
inside the Beyondles ecosystem: people sign in through the Beyondles Suite,
AI and mail go through the Beyondles platform, and every function is reachable
through the screen, a REST API and an MCP tool door for agents. The frame for
all of that is already in this repository. **Your job is the product on top of
the frame, never the frame itself.** A Lab that leaves the frame is not
accepted into the ecosystem.

Read `docs/FRAME.md` once before the first change. It is the contract; this
file is the short form.

**A Lab does its own work.** It delivers its result from start to finish by
itself: its own screens, its own background jobs, AI, web search and mail
through the platform door. An agent in Beyondles HorAIzon may use a Lab
through the MCP door, but a Lab never needs one. Never build a Lab whose work
is done by an agent in Beyondles HorAIzon, never create agents or schedules
there from a Lab, and never ship agent instructions as a prerequisite. The
test: an organisation without a single agent switches the Lab on. If it does
not deliver its result, it is built wrong.

## 1. What you may change and what you must not

Change freely (this is the product):
- `prisma/schema.prisma` — your own objects. Give every top-level object the
  access fields of migration `0004_access_lists` (never written by hand, only
  by the shared package) and `organisationId` to every tenant table. Add a migration under
  `prisma/migrations/` for every schema change.
- `src/server/services/*.ts` — one function per operation, each taking an
  `Actor`. This is where the product lives.
- `src/server/schemas/*.ts` — the zod schema of each operation (shared by
  screen, REST and MCP).
- `src/server/actions/*.ts`, `src/app/(app)/**` — screens and server
  actions as thin adapters.
- `src/app/api/v1/**` — one REST route per function, starting with
  `openMachineDoor(request, "<functionId>")`.
- `src/lib/mcp/catalog.ts` — one tool per function, with markers.
- `src/server/functions.manifest.ts` — every function with its three doors
  and its `area`.
- `src/lib/areas.ts` — the Lab's areas (card #495): the groups a person
  chooses per Beyondles key (no access, read, read and write). Customer
  words, English and German, one sentence each.
- `LAB_SCOPES` and `LAB_SCOPE_FLAGS` in `src/lib/scopes.ts` — the Lab's extra
  scopes, each with `dangerous` and `grantable` decided. Nothing else in that
  file.
- `vocabulary` in `src/server/function-catalogue.ts`, only to add a legacy
  scope name the Lab still checks.
- `src/server/services/platform-export.ts`, `platform-delete.ts`,
  `platform-delete-member.ts`, `src/server/retention/registry.ts` — add every
  new table there (tests fail until you do).
- `messages/de.json`, `messages/en.json` — all user-facing text, both
  languages, same keys. The language comes from the Suite setting via the
  `NEXT_LOCALE` cookie, default English; there is no language switcher in the Lab.
  External mails and documents also default to English unless a stored language exists.
  German always uses the formal "Sie" (see section 2).
- `src/lib/lab-nav.tsx` — the sidebar entries of your Lab's pages (only
  pages of this Lab, never a link out of it).
- `src/lib/notification-types.ts` — the notification types your Lab sends to
  members (section 2, "Notifications"); `notify()` calls at the event sites in
  `src/server/**`.
- `src/server/services/platform-export-files.ts` — `EXPORT_FILES`, the
  Lab's stored files for the tenant export as a streamed ZIP (filter by
  `organisationId`, read through your storage service; check 35b).
- `src/lib/access/registry.ts` — which things of the Lab carry an access
  list: table, title, link, the thing it lies in, who may stand on the list
  and how high. `src/lib/access/lab-principals.ts` — the groups only this Lab
  knows. `src/lib/access/labels.ts` (the badge in a list) and
  `src/lib/access/hooks.ts` (what follows when a list changes). Block 31.
- `src/server/access-exclusions.ts`, `src/server/access-unfiltered.ts` — the
  functions without a level and the queries without the access filter, each
  with its reason. The shorter, the better.
- `src/lib/lab-error-codes.ts` — `LAB_ERROR_CODES`: the Lab's own stable
  error codes (`owner_required: 409`), status 400, 403, 409, 422 or 503,
  never a frame code; thrown as `ServiceError(code, …)`; and
  `LAB_CONTAINER_REQUIRED_CODE` if programs read `container_required` (check 35k).
- `src/lib/describe-extra.ts` — `TOOL_EXTRA_RIGHTS`: per tool a synchronous
  rule that can only mark it unavailable in `/api/mcp/describe` (check 35l).
- `src/lib/customer-colour-names.ts` — `LEGACY_COLOUR_NAMES`: colours stored
  as names of an older palette, lower-case name to hex, read only through
  `customerColourStyle()` (check 35s).
- `src/lib/model-aliases.ts` — `LAB_MODEL_ALIASES`: old model names the Lab
  stored, mapped to catalogue ids (check 35p).
- `src/lib/health-extra.ts` — extra fields of the public health answer:
  state words only (one level of object or array at most), synchronous, no
  database or network (check 35d).
- `src/lib/customer-domains.ts` — customer domains for public pages, off
  by default; verified domains only (check 35f).
- `src/lib/bearer-verifiers.ts` — extra Bearer tokens the Lab already
  accepted (its OAuth door, a forwarded Suite token), only as
  `oauthDoorVerifier` / `suiteSessionVerifier` calls (check 35h); with an
  OAuth door the 401 without a token carries its discovery challenge, and
  the door's `/.well-known/...` and `/oauth/...` machine routes are public
  by the frame.
- `src/lib/lab-platform-routes.ts` and `src/app/api/lab-platform/<id>/route.ts`
  — routes for a Beyondles product acting for many organisations, each with
  its own `LAB_PLATFORM_<NAME>_KEY` and `checkLabPlatformKey` first (check 35i).
- `src/lib/retired-tables.ts` — `RETIRED_TABLES`: an old notification table
  kept only so export and deletion cover its old rows (`{ model, reason }`,
  in both platform-export and platform-delete, nothing writes to it; block 33).
- `src/lib/public-paths.ts` — the Lab's own public paths (`{ path, reason }`,
  optional `methods: ["POST"]` and then `rewriteTo: "/api/public/..."`, or
  `embed: true` for a page customers frame in their sites, one file
  extension allowed in the last segment; no imports, never at or above a
  frame path or frame page, no dot segment or `//`); each route there answers 401 or 404 itself, never a redirect
  (check 35c).
- `src/lib/embed-policy.ts` — `embedPolicyFor(pathname)`: the stored origins
  (and own language) of the object behind an `embed: true` page, or null; the
  frame validates them and sends `frame-ancestors` (never a wildcard).
- `ops/deploy/deploy.conf` — `services=`: the Compose services besides `app`
  that run the Lab's image (a worker, a jobs service); the deploy scripts
  build, start and health-check each and fail when one is not healthy.
  `mail=yes` (default) or `mail=no` (the Lab sends no mail at all).
  Optional `require=NAME_ONE,NAME_TWO`: settings in the host's `.env` the
  Lab cannot run without; the production deploy stops before the dump when
  one is missing or empty (names only, never a value), staging only logs.
  Block 22 checks all three against `docker/docker-compose.yml`, the code and
  `.env.example`.
- `messages/*.json` `noAccess.titleBlocked` / `noAccess.bodyBlocked` — the
  no-access text for an organisation the Lab is blocked for (frame page
  `/kein-zugriff`); overwrite them with the Lab's own words if needed.
- `README.md` (the one sentence and the product description), `docs/OFFEN.md`.

Never change (this is the frame, reviewed centrally):
- `src/lib/auth.ts`, `src/middleware.ts`, `src/lib/jwt-guard.ts`,
  `src/instrumentation.ts`, `src/lib/rbac.ts`, `src/lib/access/**` (except the four files above),
  `src/lib/platform-access.ts`, `src/lib/platform/**`, `src/lib/api-auth.ts`,
  `src/lib/api-keys.ts`, `src/lib/credential.ts`, `src/lib/bearer-door.ts`, `src/lib/lab-platform-door.ts`, `src/lib/request-host.ts`, `src/lib/customer-host.ts`, `src/lib/self-address.ts`, `src/lib/customer-colour.ts`, `src/lib/confirm.ts`, `src/components/frame/**`, `src/lib/public-paths-rules.ts`, `src/lib/embed-framing.ts`, `src/lib/mcp/legacy-tools.ts`, `src/lib/zip-stream.ts`, `src/lib/api-errors.ts`, `src/lib/service-errors.ts`,
  `src/lib/scopes.ts` (except `LAB_SCOPES` and `LAB_SCOPE_FLAGS`), `src/lib/rate-limit.ts`, `src/lib/actor.ts`,
  `src/lib/audit.ts`, `src/lib/subject-erasure.ts`, `src/lib/tool-door/**`, `src/lib/platform-client/**`,
  `src/lib/brain-client/**`, `src/lib/doors/**` and `src/lib/notifications/**`
  (generated from `beyondles-ai/beyondles-shared`), `src/app/api/platform-notifications/**`,
  `src/server/machine-door.ts`,
  `src/server/jobs/**` (add jobs, do not change the frame files),
  `src/app/api/platform/**`, `src/app/api/mcp/**`, `src/app/api/health/**`, `src/app/api/embed-policy/**`,
  `src/app/api/v1/openapi.json/**`, `src/app/api/v1/functions.json/**`,
  `src/lib/platform/function-catalogue.ts`,
  `src/app/kein-zugriff/**`, `src/components/app-shell/**` (the shared frame,
  generated from `beyondles-ai/beyondles-shared`), `src/app/(app)/layout.tsx`,
  `src/app/(app)/error.tsx`,
  `src/app/(app)/not-found.tsx`, `src/app/not-found.tsx`, `src/app/error.tsx`,
  `src/lib/frame.ts`, `src/lib/suite-url.ts`, `src/lib/session-cookies.ts`, the theme mapping in
  `src/app/globals.css`, `scripts/check-frame.mjs`, `scripts/rename-lab.mjs`,
  `.github/workflows/ci.yml`, `docker/**`, `ops/**` (except
  `ops/deploy/deploy.conf`; the two deploy scripts are byte for byte), `.env.example` (add your
  own variables below the frame block, never remove a frame variable).
- A subset of these files is checked byte for byte against the template
  (block 18 of `check:frame`, list in `scripts/support/frame-manifest.json`);
  the rest is reviewed. Either way, a frame file changes only by taking the
  template's version.
- **One allowed edit in a frame file:** a Lab with no internal member event
  removes the notification-types block from `src/instrumentation.ts` (the
  `if (process.env.NEXT_RUNTIME === "nodejs") { ... registerNotificationTypes ... }`
  block), together with `src/lib/notification-types.ts` and
  `tests/unit/notification-types.test.ts`, all three in one commit
  (`docs/FRAME.md` 9.7). Deleting only the file breaks the build and block 33
  of `check:frame`. Remove the `//` comment lines right above the block and
  item 5 of the header comment too (from ` * 5. The notification types` to
  the end of that comment); keep `afterRegistration` and
  `void registerInBackground().then(...)`. Block 18 accepts exactly this edit
  while `src/lib/notification-types.ts`
  does not exist; nothing else in `src/instrumentation.ts` changes.
- If a frame file truly blocks you, write the reason in `docs/OFFEN.md` and
  stop. Do not patch around it.

## 2. Rules that the checks enforce (so follow them from the first line)

- **English code.** Identifiers, comments, tests, commits, docs. User-facing
  text goes into `messages/*.json` in German and English. One language per
  file, never mixed.
- **German says "Sie".** Every German text a customer sees (messages, mails,
  documents, error texts, placeholders, aria labels) addresses the reader
  with the formal "Sie/Ihnen/Ihr" ("Geben Sie ... ein", "Bitte prüfen Sie Ihre
  Eingaben"), or uses neutral noun style for labels ("Speichern"). Never
  "du/dich/dir/dein...", never the informal plural "ihr/euch/euer...". Block 7b
  of `check:frame` and `tests/unit/i18n.test.ts` fail otherwise.
- **No provider keys, no provider SDKs.** AI through
  `src/lib/platform/llm.ts` (`{ useCase, level }`), mail through
  `src/lib/platform/mail.ts` (always with an `idempotencyKey`). Never
  `openai`, `@anthropic-ai/sdk`, `resend`, `nodemailer` or an API key of any
  provider anywhere.
- **Every query asks the access list.** One thing through `requireThing(sql,
  actor.caller, type, id, level)`, a list, count or export through
  `whereAccess(...)` inside `AND: [...]`, a new thing through `ownershipOfNew`
  and `writeThing`. Not visible is 404, too low a level 403; never a title, a
  count or an owner of a thing the caller may not see. `organisationId` comes
  from the actor, never from a request body.
- **Who sees a thing changes in the share dialog only**, by a person at the
  screen. No service, tool or form field changes a list, and nothing outside
  the shared package writes the access tables and fields.
- **One function, three doors.** Each service export is in the manifest with
  a screen door, a REST route and an MCP tool, or a written exclusion. The
  parity test fails otherwise.
- **Every function has an area.** `area: "<id>"` on every manifest entry,
  from `src/lib/areas.ts`; every area has a function; no area `A` while an
  extra scope `A:read` or `A:write` exists. The parity test
  (`manifestProblems`) and block 32 of `check:frame` fail otherwise. An
  area without a scoped machine-door function is not published
  (`withPublishedAreasOnly` in `src/server/function-catalogue.ts`, block 32).
- **Scopes.** A function needs all scopes its entry names. The one
  substitution: in area `A`, `A:read` also satisfies `read` and `A:write`
  satisfies `write`. `A:write` never satisfies `read`, an area scope never
  satisfies an extra scope, and broad `read` / `write` and `*` work as
  before. Every machine check passes the manifest entry
  (`missingScopesFor`, `requireScope(key, FUNCTIONS[id])`).
- **Keys for programs come from the Suite** (card #495). A person creates a
  key for their own program or agent in the Beyondles Suite (Settings,
  Access), never in the Lab. Never build a screen, service, route, tool or
  script that creates a key of a personal kind (`USER`, `PERSON`); every key
  the Lab creates is `kind: "WORKER"`, for its own scheduled jobs, made by a
  product admin in the Lab's settings under "Worker keys" with the note and
  Suite link above. Never break the verification of existing keys. Block 34
  of `check:frame` fails otherwise (`docs/FRAME.md` 5.4).
- **Every new tenant table** is in the export, the deletion plan, the person
  deletion plan and the retention registry. Four tests fail until it is.
- **Every tsx entry names the scripts tsconfig.** Start TypeScript outside
  Next only as `tsx --tsconfig scripts/tsconfig.json <file>` (package.json,
  shell scripts, Compose, Dockerfiles, CI): without it the `server-only`
  marker does not resolve and the process crashes at start. Every worker,
  scheduler or other tsx entry a Compose service starts checks
  `TSX_ENTRY_LOAD_CHECK=1` after its imports (print
  `tsx-entry-loaded <file>`, exit 0) and is named in an `expectEntryLoads`
  test (`tests/support/tsx-entry-load.ts`). Block 36 of `check:frame`
  (`docs/FRAME.md` 7).
- **Jobs end with one line and an exit code** (`src/server/jobs/run-job.ts`).
  No empty `catch` (a catch may stay silent only with a comment that states
  the reason as a sentence; "ignore" or "noop" is no reason), no `|| true`. Anything that deletes stops on empty input
  and on more than 10 % of a table, and is a dry run unless told otherwise.
  Every run reports to the platform's reporting desk through the frame; a
  scheduled job is in `SCHEDULED_JOBS` with its `intervalMinutes` (block 16
  of `check:frame`). Never mail staff about operations from the Lab
  (`docs/FRAME.md` 7b).
- **Closed-pages design.** Every page behind the login sits inside the shared
  frame (`AppShell`); you only fill the content. Start every page with
  `PageHeader` (kicker, two-tone title, one sentence, at most one primary
  action); use `Panel`, `StatCard`, `StatusPill`, `PageState` and the
  `by-app-*` classes. Light only: no `dark:` classes, no
  `prefers-color-scheme`, no `next-themes`. Colours only from the Beyondles
  names in `src/app/globals.css` (`text-heading`, `text-body`, `text-muted`,
  `bg-canvas`, `bg-card`, `border-line`, `bg-lavender`, `text-err`, ...),
  never `zinc-`/`slate-`/... classes, raw hex or `bg-[#...]` (HTML mail
  templates, report renderers, embeddable widgets and public pages with
  inline styles are out of scope: put them in a folder such as `emails/` or
  `embed/`, a widget script or stylesheet in `widgets/`, or a public page
  under a public path; never a page in `src/app/(app)/` or any other page
  under `src/app` outside a public path (a folder name does not exempt it),
  a React component named "widget", or a file a closed page imports; `docs/FRAME.md` 10.1,
  block 13). No own "Back to
  Suite" link and no language switch: the frame and the Suite cover them.
  The sidebar lists only pages of this Lab. Block 13 of `check:frame` fails
  otherwise.
- **Notifications** (`docs/FRAME.md` 9.7). An internal event that a signed-in
  member should know goes ONLY through the shared `notify()` from
  `@/lib/notifications/core`, ALWAYS with a `dedupeKey` (built with
  `notifyDedupeKey()` from ids, never from the time), both languages in
  `texts`, and a type that is in `src/lib/notification-types.ts`. Never your
  own mail, ntfy, `web-push`, service worker or call of `/api/v1/notify` for
  this. No own bell, no own notification table, no own notification settings
  (no switch, no quiet hours, no extra address): the person sets everything in
  the Suite profile, area "Notifications", and a link to it is the most the Lab
  shows. New types start bell only. A failed `notify()` never breaks the action.
  Mail to people outside the organisation and system mails stay mails (section
  "What the customer sees"). After changing the list: raise `definitionVersion`
  and run `npm run notifications:hash`. Block 33 of `check:frame` fails the
  direct channels and the own tables.
- **What the customer sees** (`docs/FRAME.md`, section 9). No usage figure
  in the Lab: usage is shown only in the Suite. Never cost, euro or token
  counts on a screen, in `/api/v1` or in an MCP result. Only products the
  organisation has; "Beyondles HorAIzon" in full and never while hidden.
  Mail to the customer's customers through `sendCustomerMail` (own sender
  address, never `strictFrom`). Visitor or contact data: erasure inside the
  Lab with `mayEraseSubjectData`, counts-only audit. No dashes or arrows in
  texts; every page has loading, error, empty and no-access states (a page
  that calls `notFound()` has no `loading.tsx` in or above it: decide
  not-found first, then `<Suspense fallback={<PageState variant="loading" />}>`
  around the slow part); ask
  before anything destructive. Block 15 of `check:frame` fails; the
  checklist in `docs/BUILDING.md` covers the rest.
- **AI door.** Calls to `/api/llm`, `/api/media`, `/api/embeddings` and
  `/api/mail/send` only from `src/lib/platform/`; pages, layouts and
  read-only routes never import the paid clients (block 27). A literal
  `maxTokens` is at least 1024 (block 25; the one exception is the contract probe, section 7c). No model id anywhere (block 26).
- **No own login.** No login, registration or password route, no auth or
  password library, no session cookie of the Suite named by hand: read it
  with `platformCookieName()` / `sessionCookies()` from
  `src/lib/session-cookies.ts` (block 28). No address taken from the request: no
  `.nextUrl.origin`, no `host` header (only `src/lib/request-host.ts`), no `localhost` literal in `src/`
  (block 29). No production Suite address as a fallback (block 6).
- **No staff mail, no own push.** Alerts go through the frame's reporting
  desk, never a mail to a Beyondles address; no `web-push` (block 30).
- **No own access code.** Never define `levelOf`, `whereAccess`, `canSee`,
  `canEdit` or another name of the rule yourself, never import the old
  `access-rules.ts`, never spread `...whereAccess(` (block 31). A Lab that
  still has the old columns: `docs/ACCESS-LISTS.md`.
- **Build and deploy.** Fonts are bundled through `next/font/local`, never
  downloaded (block 20). `engines` in `package.json` match the Dockerfile
  and CI Node major (block 19). Migrations are folders with a unique leading
  number (block 24); duplicates already applied on a database are listed
  once in `prisma/migration-baseline.json`, never a new one (in a pull
  request every listed folder must already be on the base branch, on
  develop for a release pull request). `.dockerignore` keeps dumps, backups and `.env` out of
  the image (block 21). Compose services have restart, health check and a
  memory limit, ports only on `127.0.0.1` (block 23). Deploy scripts never
  use `flock -n`, a seed, `docker restart` or `git clean`, and dump only
  through the host's encrypted script (block 22). Every extra service that
  runs the Lab's image is in `ops/deploy/deploy.conf` (block 22).
- **Loud mail door.** With the platform door configured, mail sends unless
  `PLATFORM_MAIL_ENABLED` switches it off (`false`, `0`, `no`, `off`); unset
  means on, an unknown value counts as off;
  `log` skips (staging); off in the app container in production fails
  every mail with `MAIL_DOOR_OFF`, never silently. `/api/health` reports
  `mail`; the production deploy stops before the migration with the door
  off unless `deploy.conf` says `mail=no`, or the server itself says
  `PLATFORM_MAIL_OFF_ON_PURPOSE=yes` next to an explicit off or `log`.
  Never an own switch or no-op mailer. A skip answers `ok` with
  `mode: "skipped"`, for `log` and for off in the job container
  (`toolchain`, no `NODE_ENV=production`): a caller that marks a mail sent
  checks `mode === "skipped"` first and leaves the record due
  (`docs/FRAME.md`, "A skipped mail is not a sent mail").
- **Never an id as an organisation name.** Show a stored organisation name
  only through `organisationNameOrNull` / `organisationLabel`
  (`src/lib/organisation-name.ts`) with `common.yourOrganisation` as
  fallback; a mirror row made from a token takes the verified name.
- **One strictness.** Every block of `check:frame` fails, the cosmetic ones
  too; there is no waiver list. The full rule book with reasons is
  `docs/FRAME.md`, section 10.
- **Docs are dated.** Every file in `docs/` carries `Checked on: YYYY-MM-DD`
  (today's date when you touch it) or is generated.
- **Extension points, not special paths** (`docs/FRAME.md`, section 7c).
  A Lab need goes into the one named place the frame offers for it:
  hand-over with the same person answers `200 unchanged` by itself with
  `UNCHANGED_REASSIGNED` (your reassign service's names, literal zeros,
  check 35r; return integer `details` if you want more counts reported);
  a next step for the caller goes into the 4th argument of `ServiceError`
  (`hint`); a sender name without own address goes into `sendCustomerMail`'s
  `sender.name`; mail attachments, the acting `userId` and the delivery
  status (uuid ids only, as the door; optional `env` argument), `cc` and `bcc` go only through `sendMail` / `getMailStatus` in
  `src/lib/platform/mail.ts`, never an own call of `/api/mail/` (check 35m);
  retention has three categories, only in `src/server/retention/registry.ts`:
  an age period (`RETENTION_REGISTRY`), the row's own date
  (`RETENTION_BY_ROW_DATE`, `dateColumn`, a `reason` and `maxDays` 1 to
  3650 after creation as upper limit) or a lifecycle (`LIFECYCLE_BOUND`,
  `endsWith: "member"` with a `PERSON_PLAN` erase, or `"organisation"`;
  check 35n); the organisation's members come only from
  `getOrganisationMembers()` in `src/lib/platform-access.ts`, never an own
  call of the Suite member route (check 35o); the model catalogue only through `listModels()` in
  `src/lib/platform/models.ts`, old model names only in `LAB_MODEL_ALIASES`
  (`src/lib/model-aliases.ts`, check 35p); text from the anonymise door is sent with `anonymised: true`. A streamed AI answer only through `streamComplete()` in `src/lib/platform/llm.ts`.
  The sign-in return address keeps the query string by itself, and
  `MCP_ENABLED=false` in the server settings closes the MCP door without
  touching REST; with an OAuth door registered, every 401 of `/api/mcp` carries
  its discovery challenge, and every 401 of a live door token (person gone,
  access withdrawn, no organisation) carries it on `/api/v1` too. No Suite address in production is `unavailable`,
  never `blocked`. Person deletion reads an optional body `{ email }` (`null` = none); rows that hang
  only on the address go into `ADDRESS_PLAN` with an executor in
  `ADDRESS_EXECUTORS` (organisation and address in every `where`). A Lab key also works as `Authorization: Bearer <key>`;
  credentials are read only by `readCredential()` (`src/lib/credential.ts`,
  check 35a), never by a route itself. A route that answers 401 reads the session with
  `getSessionState()` / `verifySuiteTokenState()` and answers 503 when the
  Suite is `unavailable`, never 401 (check 35j; a session read only through `?.`/`??` for display is not a decision); `signed-out` has a `reason`
  for the Lab's own log only. A token that is not a key (the Lab's
  OAuth door, a forwarded Suite token) is accepted only when registered in
  `src/lib/bearer-verifiers.ts` (check 35h); it then acts as a USER key of
  its person and every scope check still runs. A caller for many
  organisations never gets a machine-door key: it gets a listed Lab platform
  route with its own key (check 35i). With `EXPORT_FILES` set the tenant
  export answers the ZIP unless the caller asks for JSON only; a file that
  fails half way is never a valid-looking entry (small files are left out
  and listed, a failure in a large one aborts the download), and with
  `filesInArchive: false` the Lab's export rows never point at a file. A page open without sign-in goes into
  `LAB_PUBLIC_PATHS` (`src/lib/public-paths.ts`, check 35c), never into the
  middleware. Stored files join the tenant export through `EXPORT_FILES`
  (`src/server/services/platform-export-files.ts`, check 35b), never through
  a route of your own; every query there names `organisationId` in its own
  `where` and every yielded file carries its `organisationId`. A renamed tool keeps its old name in `aliases` on
  its catalogue entry only, never in the manifest (plain names, no own scope or area; check 35e; describe lists it too); an old tool with its own argument shape stays its own entry with `legacyOf: "<tool>"` (same function, area, scopes, route; `legacyToolProblems`). The
  dev port lives once in `LAB_DEV_PORT` (`src/lib/lab.ts`) and must equal
  package.json `"dev"` (check 35g). A raw probe of a platform edge lives
  only in `src/lib/contract-check.ts`: paths from `CONTRACT_PROBE_EDGES`,
  `maxTokens` at most 8 or at least 1024 (`/api/llm/route` is the free routing question), guarded by `contractProbeAllowed()` (blocks 25/27). Media (image, speech, music, video jobs and their download) only through `src/lib/platform/media.ts` (an image quality only as `generateImage`'s `quality`), a video always with its `callerKey` (check 35q). Absolute links from `publicBaseUrl()`, a self-call from `selfBaseUrl()` (`src/lib/self-address.ts`, the one loopback literal; block 29). A colour the customer stored only through `customerColourStyle()` / `<CustomerColour>`, never another colour in an inline style (block 13). Destructive actions ask with `<ConfirmForm>` (`disabled`, `triggerTestId` allowed) and check `isConfirmed(formData)` on the server. A daily backup only as `pre-deploy-dump.sh dump <dir> -- <command>` per part (block 22). Alert flags may sit in a bash array that always holds all three, also through a spread of an unchanged array set on an earlier line (block 17). `PLATFORM_SSO_URL` only as the fallback in one file until 2027-01-31 (block 4). The legal footer is the frame's; a Lab adds none. A change between two values is written in words ("moved from {from} to {to}"), never with an arrow. Public pages under a
  customer's own domain: switch on `CUSTOMER_DOMAINS_ENABLED` in
  `src/lib/customer-domains.ts` and match only verified domains; every host
  that is not the Lab's own address or loopback (verified or not) reaches
  only `LAB_PUBLIC_PATHS` and the frame icons; everything else is 404, also
  the machine routes and the sign-in (check 35f). Domains kept in the database:
  `CUSTOMER_DOMAINS_FROM_DATABASE = true` and `resolveCustomerHost()` from
  `src/lib/customer-host.ts` (verified rows only) in the public page. The host is read only by
  `src/lib/request-host.ts`, never for callbacks, mail or addresses.
- **Secrets never in git.** `.env` is ignored; `.env.example` has names only.

## 3. How to add a function (the recipe)

1. Schema: `src/server/schemas/<object>.ts` (zod, input and output).
2. Service: `src/server/services/<object>.ts` — `async function
   <verb><Object>(actor: Actor, input)`: `assertWritesOpen`, permission check
   (`requireThing`), for a new thing `ownershipOfNew`, write, `recordAudit`. Throw `ServiceError(code, message)` for every
   failure.
3. Screen: a server action in `src/server/actions/<object>.ts` that builds
   `uiActor`, parses with the schema, calls the service, maps errors with
   `actionErrorCode`; a page under `src/app/(app)/<object>/`.
4. REST: `src/app/api/v1/<object>/route.ts` — first line
   `openMachineDoor(request, "<functionId>")`, then parse, call, `apiJson`.
5. MCP: an entry in `src/lib/mcp/catalog.ts` with `TOOL_PREFIX`, markers
   (`access`, `idempotent`, `title` de/en, `capability` when the effect leaves
   the organisation) and `scopes`.
6. Manifest: the entry in `src/server/functions.manifest.ts` naming its
   `area`, all three doors, the scopes and the memory door (`memory`: which results it
   writes into The Brain and whether it reads, or `excluded` with the
   reason; docs/FRAME.md 4a). A function whose objects are written there
   forgets them on every delete path.
7. Texts in both language files. Tests next to the existing ones.
8. `npm run check:frame && npm test && npm run build` — all green before you
   say "done".

## 4. Before you say the Lab is ready to submit

Run, in this order, and paste the results into `docs/HANDOVER.md`:

```
npm run check:frame
npm test
npm run build
npm run docs:exclusions && npm run docs:retention
npm run simulate -- 20      # needs the platform door; skip locally without it
npm run check:frame -- --release   # before a release: "Not tested" filled
```

Fill `docs/HANDOVER.md` completely, especially **Not tested** (an empty
section is a claim that everything was tested). Then follow
`docs/BUILDING.md`, section "Submit".

## 5. What you must ask the human for

- The name of the Lab (one word, lower-case, ending in `lab`) and the one
  sentence what it does — then run `npm run rename` once.
- Retention periods for personal data, what the Lab stores, and where the
  real sample data is. Do not invent data shapes.
- Anything that mails somebody outside the organisation or deletes data:
  name it as a `destructive` tool and ask before wiring it. A tool that only
  spends money or credits is a `write` with its own scope: say what it costs
  in its description.
- Secrets, platform keys, server access: never generate or guess them. The
  Lab runs locally with `JWT_SECRET` + `ALLOW_LOCAL_JWT=true` and without a
  platform door until Beyondles provides keys.

## 6. Working style

- Read the existing example (`Note`) before writing your first object; copy
  its shape, then delete the example when your own objects replace it (keep
  the tests that enforce the frame).
- Small commits with English messages in the form `feat(notes): …`,
  `fix(export): …`, `test(parity): …`.
- Never edit generated files (`src/lib/platform-client/**`, `src/lib/brain-client/**`, `src/lib/doors/**`, `src/lib/notifications/**`,
  `docs/EXCLUSIONS.md`, `docs/RETENTION.md`); regenerate them.
- When a check fails, read its message: every message names the rule and the
  file. Fix the cause, never the check.
