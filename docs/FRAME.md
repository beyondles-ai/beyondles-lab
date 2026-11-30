# The frame — what every Beyondles Lab guarantees

Checked on: 2026-11-30

This template is the executable form of the Lab frame. A Lab built from it
passes `/lab-pipeline check` for everything that lives in the repo. The
binding operating description is `beyondles-ci/docs/SIDE-PROJECTS.md`; where
this file and that one disagree, that one wins and this template is updated.

## 1. Identity

- One name, lower-case, ending in `lab` (`src/lib/lab.ts`, `LAB_KEY`). It is
  repo, folder, Compose project, database role, subdomain, Suite `labs.key`,
  platform product key and platform service-key name.
- `npm run rename -- <name> "<Display Name>"` replaces it everywhere.
- **The Lab registers itself.** On every start `src/instrumentation.ts` calls
  `registerInBackground()` (`src/lib/platform/register.ts`): `POST
  /api/registry/self` with the Lab's own service key, body `{ name, kind:
  "lab", baseUrl, toolDoorUrl, toolDoorProtocol: "mcp" }` from `LAB_NAME` and
  `NEXT_PUBLIC_APP_URL`. The platform files it in its product registry, the
  Suite reads the registry and creates the Lab's release switch (`labs`,
  `enabled = FALSE`, `stage = 'beta'`). No platform migration, no Suite
  migration, no Suite list. **Every new Lab carries the "Beta" label** on its
  Suite tile until Niclas releases it as production-ready (decision 28 Nov
  2026); the label is switched under `/operator/labs`, per environment. It never blocks the start and does nothing without a platform door.
  What stays manual: the service key named exactly `LAB_KEY`, and releasing
  the Lab under `/operator/labs`. Protection and product-specific role names
  are set by a platform migration only. Fallback for a Lab that cannot
  register: the two migrations as before (platform `products`, Suite `labs`).

## 2. Sign-in: the Suite is the only login

- No password form, no registration, no own session lifetime.
- The Lab reads the cookie `platform-auth-token` and asks
  `GET <NEXT_PUBLIC_PLATFORM_URL>/api/auth/me` (`src/lib/auth.ts`). Each
  environment asks ITS OWN Suite. Sign-in and the gate have no production
  fallback (the middleware answers 503 and Compose refuses to start without
  the variable); only the "back to Suite" links fall back to beyondles.ai.
- The cookie's name depends on the environment (card #466). Staging lives
  under the same domain `.beyondles.ai` as production, so the staging Suite
  adds a suffix to its session cookies: `platform-auth-token-staging`,
  `platform-session-hint-staging`. The Lab reads the names through
  `src/lib/session-cookies.ts` (`AUTH_COOKIE_SUFFIX`), never as a literal: in
  the middleware, in `src/lib/auth.ts`, in every call to the Suite, and it
  hands the hint cookie's name to the shell (`sessionHintCookie`).
  `AUTH_COOKIE_SUFFIX` is **always the value of the Suite this environment
  signs in against** (`NEXT_PUBLIC_PLATFORM_URL`): `staging` against the
  staging Suite, not set against the production Suite. A Lab that looks for
  another name than its Suite writes finds no sign-in; a malformed value
  stops the request instead of falling back to the names of production.
- `organisationId` comes from the confirmed token, never from the answer body,
  never from a request. Empty or non-uuid = reject. A platform answer for a
  different organisation than the token is refused (`src/lib/rbac.ts`).
- `JWT_SECRET` only with `ALLOW_LOCAL_JWT=true` and only in development/CI.
  A production process with `JWT_SECRET` and without the switch refuses to
  start (`src/lib/jwt-guard.ts`, `src/instrumentation.ts`); with the switch
  (E2E only) it starts and logs loudly.

## 3. Access in three levels

1. **Release switch (Suite):** `GET <suite>/api/labs/<LAB_KEY>/access`,
   default OFF, exceptions per organisation. Suite row first, then roll out.
   (`src/lib/platform-access.ts`)
2. **Product access (platform):** `GET <PLATFORM_API_URL>/api/access/me?product=<LAB_KEY>`
   with the Lab's service key and the person's cookie. Fail closed.
   (`src/lib/platform/access.ts`)
3. **Container on the row:** `visibility`, `ownerUserId`, `collectionId` on
   every top-level object; `visibleWhere` / `canSee` / `canEdit` in
   `src/lib/access-rules.ts` are the only filter. The example object uses
   `visibleWhere` on every read; a Lab that adds updates uses `canEdit`
   before every write. The local fallback context applies only while the
   platform door is NOT configured; once it is, the platform's "no" is final.

The three files are thin layers over the shared access code in
`src/lib/platform-client/` (generated from `beyondles-ai/beyondles-shared`,
checked in CI, never edited here). `/api/health` reports the door in the one
vocabulary of every product: `ok`, `local`, `unconfigured`, `off`.

People without access land on `/kein-zugriff`: the shared no-access page
(`NoAccess`, section 3a) with "Back to Suite" and, for the wrong account,
"Switch account". When the Suite is unreachable or the platform door is
missing, the same page shows the frame with the error state instead, because
"ask your admin" would be the wrong advice there. The Suite tile points at
`/`, which IS the app.

## 3a. The screen: the shared frame (closed pages)

Every page behind the login looks the same in every Beyondles product
(design system "closed pages v1", approved 2026-10-13, card #350). The frame
is not built here; it comes from `beyondles-ai/beyondles-shared`, module
`app-shell`, as a generated copy in `src/components/app-shell/` (the
version is the one line `version` in `.beyondles-shared.json`; this file
names no number, so it cannot drift from it, and the CI step "Shared code is
unchanged" uses the same tag). Never edit the copy: that step fails on any
difference. What a host must do is
in `app-shell/HOST-CONTRACT.md` in the shared repo.

- **Signed-in layout** `src/app/(app)/layout.tsx` renders `AppShell`:
  sidebar (Lab name with the "LAB" tag, white, the Lab's own pages only),
  topbar (breadcrumb, notification bell, "Back to Suite ↗", person menu), organisation chip,
  slim footer (Imprint, Privacy, Terms, AI notice). Pages only fill the
  content area.
- **Sidebar = this Lab only.** Overview, the Lab's objects, and under "Lab"
  the Lab's own settings (admins only). Never a link out of the Lab: Back to
  Suite, Profile, Organisation settings (organisation owners and admins only),
  Help and docs, Switch account and Sign out live in the frame.
- **Links from the server.** `src/lib/frame.ts` builds them on every request
  from the Suite of the running environment (`platformUrl()`, never a value
  baked in at build time) with `src/lib/suite-url.ts`: profile
  `<suite>/settings/profile`, organisation settings `<suite>/admin/organisation`,
  help `https://docs.beyondles.ai`, sign out `<suite>/logout`, switch account
  `<suite>/accounts?callbackUrl=<this Lab's start page>`. It also reads the
  cookies `platform-session-hint` (account-change guard) and `NEXT_LOCALE`.
- **Release prerequisite: the Suite's `/logout` and `/accounts` pages.** Both
  come with the Suite's closed-pages release (card #350). Until the Suite on
  `main` has them, "Sign out" in the person menu of a production Lab leads to
  a 404 page ("Switch account" stays hidden until the Suite writes the
  session-hint cookie). So this template, and every Lab built from it, goes
  to `main` only after (or together with) that Suite release. If a Lab must
  go live earlier, point `signOut` in `src/lib/suite-url.ts` at
  `<suite>/api/auth/logout` (it exists on both Suite branches) and switch
  back afterwards.
- **Sidebar entries** live in `src/lib/lab-nav.tsx`: the signed-in layout and
  the root not-found page both use it.
- **Organisation chip = display name.** The Suite's `/api/auth/me` answers
  with `organisation: { id, name }`; `src/lib/auth.ts` keeps the name as
  `session.organisationName` when its id equals the token's organisation.
  Show it through `organisationDisplayName(session)`, which falls back to the
  slug when the name is missing. The organisation mirror row stores the same
  value.
- **No-access page** passes `signedInAs` (the session's e-mail), so a person
  with several Beyondles accounts sees which one is signed in.
- **Language** from the Suite (`NEXT_LOCALE`), English by default, every text
  in English and German. No language switch in the Lab.
- **German addresses the reader with the formal "Sie"** (decision of
  2026-10-13, card #350), like the whole Beyondles platform: "Sie/Ihnen/Ihr",
  "Geben Sie ... ein", or neutral noun style for labels ("Speichern"). Never
  "du/dich/dir/dein...", never the informal plural "ihr/euch/euer...".
  `check:frame` block 7b and `tests/unit/i18n.test.ts` fail on informal
  address in `messages/de.json` (rule and allow-list in
  `scripts/support/informal-address.mjs`). The `share` namespace comes in the
  Sie variant (`.beyondles-shared.json`, `messages.de.variant: "sie"`).
- **Page structure.** Every top-level page starts with `PageHeader` (kicker,
  two-tone title, one sentence, at most one primary action). Content uses
  `Panel`, `StatGrid`/`StatCard`, `StatusPill`, `PageState` and the classes
  `by-app-table`, `by-app-rows`, `by-app-btn`, `by-app-text-link`.
- **States.** No `src/app/(app)/loading.tsx`: a group-wide loading boundary turns
  `notFound()` into HTTP 200 instead of 404 (`check:frame` flags it). A page that
  needs a loading state renders `PageState variant="loading"` in its own
  `loading.tsx` next to a page that never calls `notFound()`.
  `src/app/(app)/error.tsx` ("Try again", "Contact support"),
  `src/app/(app)/not-found.tsx` (`notFound()` inside the signed-in area),
  `src/app/not-found.tsx` (an address that matches no page: inside the frame
  for a signed-in person, never Next's unstyled 404), `src/app/error.tsx`
  (a failing layout),
  empty lists with `PageState variant="empty"`.
- **Look.** Light only: no dark mode, no `dark:` classes, no theme switch.
  Fonts Poppins (headings) and Inter (text) through `next/font`
  (`src/app/layout.tsx`, which also sets `--by-app-font` and
  `--by-app-font-head` via `src/app/globals.css`). Colours, radii and the
  shadow only from the Beyondles names in `src/app/globals.css` (`canvas`,
  `card`, `line`, `heading`, `body`, `muted`, `brand`, `lavender`, status
  colours `ok`, `err`, `wait`); never Tailwind's default palettes or raw hex.
- **Checked by** `npm run check:frame`, block 13: the manifest entry, the
  layout rendering `AppShell` with its stylesheet, `NoAccess` on
  `/kein-zugriff`, no dark mode or theme switching, no default palette, raw
  hex or arbitrary colour in `src/` (generated folders and the theme mapping
  in `globals.css` excepted), no own "Back to Suite" link or text, no
  language switch, and the root `src/app/not-found.tsx` with the styled,
  translated state. `tests/unit/app-shell-frame.test.ts` checks the layout and
  the Suite links.

## 4. The platform door

- No provider key, no mail key, no provider SDK. Text AI through
  `POST /api/llm/complete` (`src/lib/platform/llm.ts`), images and speech to
  text through `POST /api/media/image` and `/api/media/stt`
  (`src/lib/platform/media.ts`), embeddings through `POST /api/embeddings`
  (`src/lib/platform/embeddings.ts`), mail through `POST /api/mail/send`
  (`src/lib/platform/mail.ts`), all with `X-API-Key: PLATFORM_API_KEY`.
- The Lab names what it needs, never a model: `useCase` (`general`,
  `writing`, `verification`, ...; `image` and `stt` on the media door) plus
  `level` (`economy`, `workhorse`, `frontier`). A model the CUSTOMER chose
  goes as `{ model, fallback }`. The old `tier` (`fast`/`balanced`/`best`)
  still works for existing callers of `complete` and is sent as
  `useCase: "general"` with the matching level (`TIER_TO_LEVEL`).
- Files go to the model inline: a message's `content` is a string or an
  array of blocks, `{ type: "text", text }`, `{ type: "image", mediaType,
  data, name? }` and `{ type: "document", mediaType, data, name? }` (`data` is
  plain base64; files only in user messages). The door passes a PDF to the
  model, turns Word, PowerPoint and Excel into text and stores nothing. The
  client refuses before any call what the door would refuse (`checkContent`):
  unknown types, more than `LLM_MAX_FILES_PER_REQUEST` (20) files, a file
  above `LLM_MAX_FILE_BYTES` (20 MB decoded), a body above
  `LLM_MAX_BODY_BYTES` (50 MB); these mirror platform-api
  `src/llm/files/validate.js` and `src/server.js`. A call with an image or a
  PDF goes only to a model that reads it; when none of the allowed models
  does, the door answers `422 MODEL_NO_FILE_SUPPORT`, so a Lab that can do
  without the file asks again without it. A string content behaves exactly
  as before.
- Embeddings go into a store named `<LAB_KEY>.<name>` (`storeFor`); the
  platform pins each store to one model. `needsReembedding: true` in an
  answer means the stored vectors must be rebuilt.
- Purposes are `<LAB_KEY>.<action>` (`purposeFor`), stable forever.
- Retry only on 429/503 (`postDoor`), never after a timeout or a lost
  connection: a completion, an image or a transcription may already be
  billed. The door's two refusals (below) are never retried, whatever the
  status. Embeddings are the exception (free, no side effect) and retry a
  network error too. Mail only with an `idempotencyKey`.
- **Notifications for members** (internal events, never mail to outsiders)
  go through the platform's notification door, `POST /api/v1/notify`, with
  the shared `notify()` from `src/lib/notifications/core` (module
  `notifications`, same key `PLATFORM_API_KEY`). The Lab never calls ntfy,
  Resend or a push service for this and keeps no notification settings of
  its own. Section 9.7.
- Fixed variable names: `PLATFORM_API_URL`, `PLATFORM_API_KEY`,
  `PLATFORM_EXPORT_KEY`, `PLATFORM_DELETE_KEY`, `PLATFORM_REASSIGN_KEY`,
  `NEXT_PUBLIC_PLATFORM_URL`, `ON_BEHALF_ISSUER`, `BRAIN_API_URL`. `PLATFORM_SSO_URL` is retired and refused by the frame check.

### 4.1 When the door refuses an AI call

The door refuses on purpose when the organisation's package is used up
(HTTP 402, `USAGE_LIMIT_REACHED`) or a spending ceiling is reached (HTTP 429,
`QUOTA_EXCEEDED`; the search route answers 402 for this). That is a stop, not
a crash. The failure keeps the shape `{ ok: false, status, code, message }`.

- Ask `aiRefusalCode(failure)` (`src/lib/platform/llm.ts`). It matches the
  CODE only, never the status or the message, and returns `null` for every
  other failure.
- Never retry. `postDoor` already does not; do not add a retry loop of your
  own around a refused call, and do not count it as an outage.
- Show `common.aiUnavailable` (German: "Die KI-Funktionen stehen im Moment
  nicht zur Verfügung. Bitte wenden Sie sich an Ihre Administratorin oder
  Ihren Administrator."). Never show the door's `message`: it can contain
  money amounts. Use no money, package or limit words in your own text.
- Where the AI part is optional (a digest, a suggestion), leave it out and
  carry on. Where it is the point of the action, stop the action and show the
  sentence. Do not charge the person's own allowance (a draft budget, a
  counter) for a refused call: count only after the door accepted the call.
- Do not log the refusal as an error that pages somebody; it is an expected
  state of the organisation.

## 4a. The memory door (The Brain)

Every Lab is connected to The Brain, the organisation's knowledge layer
(card #377). A Lab drops its finished RESULTS there (a decision, a fact, an
event such as "signed", a task with owner and due date) and reads what the
organisation already knows. Never raw material: no transcripts, documents,
contact lists, drafts or e-mail addresses.

- **The client is shared.** `src/lib/brain-client/` is a generated copy of
  the module `brain-client` from `beyondles-ai/beyondles-shared` (manifest
  `.beyondles-shared.json`). Never edit it; usage and retry guidance are in
  `brain-client/README.md` in the shared repo. The client is mandatory, also
  for a Lab that writes nothing yet.
- **The wrapper is the Lab's.** `src/lib/platform/memory.ts` builds the
  client lazily (`brain()`, `null` while not configured) with an on-behalf
  token from the platform (audience `brain`) through the Lab's own token
  helper `src/lib/platform/on-behalf.ts`. A Lab holds NO Brain key.
- **The address** is `BRAIN_API_URL`, the Brain API host of THIS
  environment: `https://api.beyondles.ai` in production, the staging Brain
  API on staging, `http://localhost:3336` locally. The platform registry's
  `brain` entry is the dashboard address and is not used. Refused, and
  reported as `brain: "wrong-host"` in `/api/health`: the dashboard hosts
  (`brain.`, `brain-staging.`, `brain-admin.`), a platform host
  (`api-staging.beyondles.ai` is the PLATFORM on staging), plain `http://` to
  a public host, an `/api` suffix, and the production Brain from a staging
  Lab (`ON_BEHALF_ISSUER` ending in `:staging`). Missing settings are
  `unconfigured`; the Lab then sends nothing and everything else works.
- **What a function does with The Brain** is declared in the functions
  manifest, field `memory` of every entry: `{ writes: [kinds], reads: bool }`
  (kinds `fact`, `decision`, `event`, `task`, `text`) or
  `{ excluded: "<reason>" }`. The template's notes are raw material and say
  so. Write with `brain()?.remember(ctx, { sourceRef, kind, title, content,
  object })`: `sourceRef` is stable (`note:<id>`, `noteSourceRef`), `object`
  carries the record's visibility, owner and collection, and The Brain picks
  the brain of that level. Write from a job, not from the request: the
  client's `enqueueRemember` builds the payload for the Lab's own queue,
  `retryAdvice` says what to do with each error (402 park with a notice,
  429 back off, 401/404 mark the edge broken). Read with `recall`, which
  never throws (an empty list and a `failure` for a notice).
- **Deleting an object forgets it.** Every delete path calls the wrapper's
  forget: `deleteNote` and `expireNotes` (`forgetDeletedObjects`, after the
  delete and its audit row, never failing it, waiting at most the client's
  10 s, failures logged with ids and codes), the tenant
  deletion (one forget per prefix in `MEMORY_REF_PREFIXES`, after the commit
  and again on a repeated run, reported as a `brain` item) and the person
  deletion (the person's PRIVATE notes, BEFORE the transaction, so a failure
  leaves the database untouched and the next run still finds every id). A
  refusal for an organisation that is no longer active is a `skipped` item:
  The Brain erases that tenant itself in the platform's deletion run.
  `tests/unit/platform-delete-coverage.test.ts` fails a service file that
  removes rows without a forget. Retention redaction does not forget: the
  results in The Brain outlive the raw material on purpose.
- **The edge is checked daily.** `brain-memory-recall` in
  `src/server/jobs/contract-edges.ts` asks the Lab's own staging server,
  `GET /api/platform/brain-status?organisationId=<uuid>` with the export key
  (section 6), because the staging Brain API is reachable over the private
  network only, never from the GitHub runner. The Lab
  (`src/lib/platform/brain-status.ts`) runs the host check above, then one
  `POST /api/memory/recall` with a real on-behalf token, and answers `200`
  with a state only: `ok`, `unconfigured`, `wrong-host` (no call) or `failed`
  (client code and HTTP status). Never a setting's value, never the items. A
  Lab that is not explicitly production never calls the production Brain.
- **Block 14 of `npm run check:frame`** (rule in
  `scripts/support/memory-door.mjs`, tested in
  `tests/unit/memory-door.test.ts`) fails a Lab without the module or the
  wrapper, a manifest entry without `memory` (or with an unknown kind or an
  exclusion without a reason), and, as soon as any function writes, a delete
  path without a forget.

## 5. Headless: one function, three doors

**The rule (owner, 06.10.2026):** every function of a Lab exists ONCE in the
code and is reachable through the screen AND two machine doors: REST
`/api/v1` (API key, for programs) and the tool door `/api/mcp` (MCP, for
agents). Same function, same permission checks, same audit trail, whichever
door is used. Since 06.10.2026 the template makes this true by construction;
the parity test fails the build when it is not.

### 5.1 The shape of a function

- **One service function per operation** (`src/server/services/<object>.ts`).
  It takes an `Actor` (`src/lib/actor.ts`: who acts and through which door,
  `ui` | `api-key` | `on-behalf` | `worker`) and does everything that must be
  identical across doors: the permission check (container rules,
  `src/lib/access-rules.ts`), the container choice for new rows
  (`chooseContainer`), the write, and the audit line (`recordAudit`,
  `src/lib/audit.ts`). "No person behind it" (worker key, organisation or
  collection agent) is decided once, in `Actor.personUserId`.
- **Doors are thin adapters**: parse with the shared zod schema
  (`src/server/schemas/<object>.ts`), build the actor (`uiActor` in a server
  action or page, `openMachineDoor` in a route), call the service, map errors.
  A server action or route that writes an audit line or chooses a container
  itself is a review finding.
- **One error mapping** (`src/lib/service-errors.ts`): a service throws
  `ServiceError(code, message)`; `withErrorEnvelope` turns it into the HTTP
  envelope, `actionErrorCode` into `?error=<code>` for the screen, and a tool
  sees `<code> (HTTP <status>): <message>` (`toolErrorFromHttp` over HTTP,
  `toToolResult` when it calls a service directly). Not found and "not yours"
  answer the same.
- **Container default: private to the acting person.** A wider container is
  always an explicit choice. A credential without a person (worker key,
  organisation agent) has no private container and must name `organisation`;
  without it the answer is `400 invalid_request` (`container_required`), never
  a silent widening. A collection agent creates in its own collection only.
  One function, `chooseContainer`; there is no second default in any door.
- **Audit**: the line (action, object, title, details) is identical across
  doors. Only the actor form differs, as the platform requires: the screen
  sends the person's Suite token, a key or token with a person sends
  `actorUserId` (the key's creator or the token's person, never anyone taken
  from the data), and a credential without a person sends `system: true` (the
  Suite shows "System"). A protocol line never throws and never blocks the
  write. Action names: `object.created|updated|visibility_changed|deleted`,
  otherwise `<LAB_KEY>.<what>`.

### 5.2 The functions manifest and the parity check

`src/server/functions.manifest.ts` lists every service export with its
area (`area`, section 5.3a), its scopes, its screen door (`action`, `page`), its REST route, its MCP tool, or
`{ excluded: "<reason>" }` per door. `tests/unit/parity.test.ts` reads
`src/server/services`, `src/server/actions`, `src/app/api/v1` and the MCP
catalogue and fails when:

1. a service export is missing from the manifest;
2. an entry names an action, page, route or tool that does not exist (or a
   route opens the door for another function, or a tool declares other scopes
   or calls another route than its entry);
3. a route, tool or action exists that the manifest does not know;
4. an entry lacks a door without an `excluded` reason;
5. an entry has no area or names an unknown one, an area has no entry, or an
   area collides with a scope (`manifestProblems`, section 5.3a).

Whole service files outside the rule (the platform's export, deletion and
hand-over calls) are listed in `FRAME_SERVICES`, screen mechanics such as
"dismiss the new key" in `SCREEN_HELPERS`, `/api/v1/openapi.json` and
`/api/v1/functions.json` in `INFRASTRUCTURE_ROUTES`, each with a reason.

**Deliberate exclusions** live in the manifest, nowhere else.
`docs/EXCLUSIONS.md` is generated from it (`npm run docs:exclusions`) and a
test fails when it is stale. `docs/OFFEN.md` no longer lists missing doors.

### 5.3 The machine doors

**The door code is the shared module `doors`** (beyondles-shared, since 1.5.1, now 1.16.2,
card #383), generated into `src/lib/doors` and never edited here: the door
contract (`src/lib/doors/door-contract.md`: order, error codes, JSON-RPC
mapping, credentials, scope names), manifest types, parity check and reader,
OpenAPI and exclusions renderers, scope model, rate limiter, on-behalf
verifier, token door, release gate, tool markers, describe answer and call
log. The Lab keeps what is its own: the manifest, its scope vocabulary
(`LAB_SCOPES`), the settings the shared code reads
(`src/lib/tool-door/host.ts`), `openMachineDoor`, `requireApiKey` and thin
wrappers that keep the import paths (`src/lib/scopes.ts`,
`src/lib/rate-limit.ts`, `src/lib/openapi.ts`, `src/server/parity.ts`,
`src/server/exclusions.ts`, `src/lib/platform/on-behalf.ts`,
`src/lib/tool-door/*.ts`). The door also accepts a **Beyondles key**, created
by a person in the Suite (Settings, Access): sent as `x-api-key`, it is
exchanged at the platform (`POST /api/keys/exchange` with
`PLATFORM_API_KEY`, `src/lib/tool-door/key-exchange.ts`: shape filter, token
reused for at most 60 seconds, refusals remembered for 60 seconds, 30 new
exchanges per minute and client address) for a key token
(`typ: beyondles-obo-key+jwt`) that then takes the token path; a client
that exchanged the key itself sends that token as `Bearer`. In both forms a
Beyondles key is a key: release gate, rate limit per key (`key:<id>`), and
exactly the scopes of its `scp` claim with the Lab prefix stripped
(`examplelab:write` becomes `write`, `examplelab:notes:read` becomes
`notes:read`); its owner is checked at the platform like every person.

- `POST /api/mcp` serves the tool catalogue (`src/lib/mcp/catalog.ts`) over
  Streamable HTTP; `mcp/server.mjs` is the stdio bridge for Claude Desktop/Code.
- **`openMachineDoor(request, "<functionId>")`** (`src/server/machine-door.ts`)
  is the first line of every `/api/v1` handler: credential (`requireApiKey`),
  release gate, rate limit, the function's scopes from the manifest (with
  its area scopes, section 5.4), the worker-only rule, and the `Actor`.
- **Two credentials, one entry** (`requireApiKey`, `src/lib/api-auth.ts`):
  - `x-api-key`: a key of this Lab. USER keys act as their creator (asked at
    the platform per request), WORKER keys see organisation rows only.
  - `Authorization: Bearer <on-behalf token>`: another Beyondles product
    (Beyondles HorAIzon, another Lab) calling for an organisation, a person
    or an agent. The platform signed it for audience = `LAB_KEY`; the Lab
    verifies it with the platform's public keys (`src/lib/platform/on-behalf.ts`,
    the re-export of the shared verifier, checked by the frame check). The view follows the agent:
    organisation agent = worker view, collection agent = its collection only
    (`source: "agent"`), private agent = its owner, no agent = the person
    (`sub`), neither = worker view. Every named person is checked at the
    platform (floor, membership, product access).
  - Both together: `400 ambiguous_credential`. Without `ON_BEHALF_ISSUER` a
    token answers `503`; keys keep working.
  - A route reserved for WORKER keys also requires `via === "api-key"`: an
    organisation agent gets the worker view but never a worker-only route.
- **Release gate (level 1 for machines).** A key works only for organisations
  the Lab is released for in the Suite (`src/lib/tool-door/release-gate.ts`,
  `GET /api/registry/released` at the platform, 60 s cache, 15 minutes of
  grace during an outage, not applied by a platform without the route).
  Classic tokens are not gated here: the platform issues none for an
  unreleased Lab. A Beyondles key is gated in both forms.
- **Markers.** Every tool says what it does: `access` (`read`, `write`,
  `destructive` = deletes data that cannot be restored, or reaches somebody
  outside; spending money or credits alone is a `write`),
  `idempotent`, `title` in German and English, and a `capability`
  (`mail.send`, `post.publish`, `calendar.write`) when its effect leaves the
  organisation through a connected account. `tools/list` carries them as
  MCP `annotations` and `_meta["ai.beyondles/capability"]`.
- **Prefix rule.** `TOOL_PREFIX` is declared once in `src/lib/lab.ts`; every
  tool name starts with it, is at most 48 characters and unique.
  `tests/unit/tool-catalog.test.ts` runs `catalogProblems` on the catalogue.
- **Describe route.** `GET /api/mcp/describe` (same credentials and checks as
  `/api/mcp`) lists every tool with markers, titles, `scopes` and
  `available` (the caller's credential covers the tool's scopes, with the
  area substitution of its manifest entry, exactly as at the REST door).
- One log line per `tools/call`: `[tool-door] via=… cp=… org=… sub=… agent=…
  tool=… outcome=… jti=… key=…` (`key` = the Beyondles key behind the call),
  never arguments or results.
- `GET /api/health` reports `onBehalf: "ok" | "unconfigured"`.
- Lab-to-Lab calls: `createLabToolClient` (`src/lib/tool-door/lab-client.ts`)
  gets a token with the Lab's own service key and calls the target's door.
- The door code under `src/lib/doors/` is generated from beyondles-shared
  (`.beyondles-shared.json`, checked by `beyondles-shared/check`); change it
  there, never in a Lab. That shared check does not run in the public
  template or in a Lab outside the organisation, so `check:frame` block 5d
  also pins the sha256 of every file of the copy (`scripts/support/doors-pin.mjs`,
  doors 1.16.2). A doors sync updates that pin in the same PR.
- The core products (The Brain, Beyondles HorAIzon, Beyondles Suite) carry the
  same doors. `node scripts/check-frame.mjs --profile core --root <product>`
  checks one of them: its `doors.config.json` names the manifest, the parity
  test, the machine door, the MCP and OpenAPI routes, the exclusions doc and
  the doors copy (with `variant` for the CommonJS copy); block 5d holds that
  copy to the same pin, in the flavour the product declares (`ts`, `ts+.js`
  or `cjs`). Block 4 fails a Lab-style provider key or an AI SDK; provider
  keys under the platform's names (`PLATFORM_LLM_*_KEY`) and calls to
  provider hosts print as a `warn` row that names them, never as `ok`
  (The Brain still holds such keys; profile lab fails them as rule 11).

### 5.3a Areas and the function catalogue (card #495)

A person who creates a Beyondles key in the Suite chooses per AREA of a Lab
what the key may do: no access, read, or read and write; the sensitive
extras stay separate ticks. Everything the key screen shows comes from the
Lab itself, nothing is kept by hand in the Suite.

- **Areas** are declared once in `src/lib/areas.ts` (`defineAreas`): 1 to 15
  (4 to 15 for a real Lab), ids `^[a-z][a-z0-9_]{1,30}$`, titles and a
  one-sentence description in customer words, English and German. The
  template has `notes` and `keys`; replace them with your own.
- **Every manifest entry names its area** (`area: "<id>"`), also screen-only
  and worker functions. The Lab's `FunctionEntry` type makes it required;
  `service` stays the file the function lives in.
- **Collision rule:** neither `<area>:read` nor `<area>:write` may already
  be a scope of the Lab. `notes:delete` next to the area `notes` is fine; an
  extra `reports:read` blocks an area `reports`, and so does a legacy name
  `reports:read` added to `vocabulary` in `src/server/function-catalogue.ts`.
- An area whose functions are all screen-only or worker functions (the
  template's `keys`) gives a key nothing: the platform derives no
  `<area>:read` / `<area>:write` for it, because no machine door would use
  them. It still exists, because every function needs an area.
- **Scope texts:** `LAB_SCOPE_FLAGS` in `src/lib/scopes.ts` decides for
  every extra scope `dangerous` (deletes, erases, sends to the outside,
  cancels, publishes, revokes, administers or spends credits; the key screen
  marks it "sensitive") and `grantable` (`false` = never on a Beyondles key,
  for worker-only or own-key-only scopes).
- **The catalogue** is built by `src/server/function-catalogue.ts` from the
  manifest, the areas, the scope texts and the MCP tool titles. It lists every
  function with a REST or MCP door that needs a scope; screen-only, worker
  and scope-free functions stay out (they still need an area). No cost,
  price or rate fields.
- `GET /api/v1/functions.json` serves it, public like `openapi.json`
  (`Cache-Control: public, max-age=300`).
- `src/instrumentation.ts` pushes it to the platform at start and every
  6 hours (`src/lib/platform/function-catalogue.ts`:
  `PUT <PLATFORM_API_URL>/api/registry/self/functions` with
  `PLATFORM_API_KEY` as `X-API-Key`, never following a redirect). Without a
  platform door, and during `next build`, it does nothing; a failure is one
  log line without the key and a retry after 1, 5 and 30 minutes.
- **Checks:** the parity test asserts `manifestProblems(catalogueInput())`
  is empty (runtime, also sees entries built by helper functions);
  `check:frame` block 18 reads the same rule from the files
  (`scripts/support/key-areas.mjs`) and fails when the areas file, the
  manifest, the scopes file, the route, the publisher or
  `src/instrumentation.ts` is missing.

### 5.4 Scopes on machine credentials

`src/lib/scopes.ts`. A key carries `read`, `write` and the Lab's own extra
scopes (`LAB_SCOPES`, named `<object>:<verb>`, one for every operation that
deletes data, reaches a person outside the organisation, or spends money or
credits; the example has `notes:delete`). A function needs ALL scopes its
manifest entry names. **The one substitution** (card #495): for a function in
area `A`, the area scope `A:read` also satisfies a required `read`, and
`A:write` a required `write`. Nothing else: `A:write` does not satisfy
`read` (as `write` does not imply `read`), an area scope never satisfies an
extra scope (`notes:delete`), another area's scope does nothing, and broad
`read` / `write` and `*` behave exactly as before. An area scope is a
narrower stand-in for a base scope, so no existing key gains or loses
rights. Every machine check of a function goes through `missingScopesFor` /
`hasScopesFor` with the manifest entry (`requireScope`, the describe route).

- **New keys: read only.** The key form offers every scope as a tick box; the
  list shows each key's scopes. The Lab's own keys never carry area scopes
  (`normaliseKeyScopes` keeps the vocabulary only); area scopes come from a
  Beyondles key.
- **Keys from before scopes** carry `*` (full access, also to scopes added
  later), set by migration `0002_api_key_scopes`. Their owners narrow them by
  creating a new key and revoking the old one; the list marks them.
- **On-behalf tokens**: `scopesFromClaims` is the one mapping. A classic
  token carries no scopes and gets the fallback rule (`onBehalfScopes`): a
  token that names a person gets every scope (the person is checked at the
  platform per request, and the calling product's agent safety asks a human
  before a `destructive` tool); a token without a person gets `read` and
  `write` only. A Beyondles key's token gets exactly its `scp` entries for
  this Lab, prefix stripped, never the fallback.
- **People in the screen** are not scoped: their limit is the container rule
  in the service, which every door shares.
- `requireScope` (`api-auth.ts`) takes the manifest entry, answers
  `403 insufficient_scope` and names the missing scopes. Every tool declares `scopes` in the catalogue (the
  parity test compares them with the manifest); `/api/mcp/describe` shows
  them and sets `available` from the caller's credential.

### 5.5 Rate limit

In `requireApiKey`, after the credential is known and (for a key) after the
release gate, as door contract section 2 orders it, for `/api/v1` and
`/api/mcp` separately (`src/lib/rate-limit.ts`). Per key (`key:<id>`) or per
calling product and organisation (`cp:<product>:<org>`). Defaults per
minute: 120 per key on `/api/v1`, 60 per key on `/api/mcp`, 600 per calling
product on each door; `API_RATE_LIMIT_PER_MINUTE`,
`MCP_RATE_LIMIT_PER_MINUTE`, `ON_BEHALF_RATE_LIMIT_PER_MINUTE` (empty =
default, `0` = off). Over the limit: `429 rate_limited` with `Retry-After`
(JSON-RPC `-32029` on `/api/mcp`). A tool call also passes `/api/v1`, so keep
the v1 limit above the MCP limit.

**Per process.** The default store is in memory: each container and each
restart counts from zero. Right for one container per environment (the
Playground). A Lab with several replicas calls `setRateLimitStore` once at
start-up with a shared store. The shared tool door keeps its own coarser
token limit (1200 per minute), unchanged.

### 5.6 OpenAPI for `/api/v1`

`GET /api/v1/openapi.json` (OpenAPI 3.1) is generated by `src/lib/openapi.ts`
from the manifest and the same zod schemas the routes parse with, with zod's
built-in `z.toJSONSchema` (no extra dependency). Every operation carries
`x-required-scopes`, worker routes `x-worker-only`. **Public**, like
`/api/health`: it describes the Lab's surface, never tenant data, and a
program needs it before it holds a key; every operation still needs its
credential. `/api/mcp/describe` keeps describing the tools.

### 5.7 How a tool reaches the function (decided once)

- **Default, recommended: tool → `/api/v1` over HTTP with the caller's
  credential** (`src/lib/mcp/server.ts`). One authorisation path; a tool can
  never do more than the API, and the scope, rate limit, error and audit of
  the route apply unchanged.
- **Calling the service directly from the tool** is acceptable when the
  self-call is a real cost (large payloads, many calls per tool, a runtime
  without a reachable own address). It must then share the adapter helpers:
  `openMachineDoor` for credential, scopes and actor (the tool passes the
  incoming request), the same zod schema, `toToolResult` for errors. Its
  catalogue entry has no `toCall` route check, so review it by hand.
- **Screen calls `/api/v1` (AdvisorLab style)** is allowed and even preferred
  for new screens: exactly one path per function, the screen is a client like
  any other. Trade-offs: the browser needs a credential for `/api/v1` (a
  session-to-actor bridge in `openMachineDoor` that accepts the Suite cookie
  as door `ui`), no server actions and so no progressive enhancement, and an
  extra hop on server-rendered pages. Until a Lab builds that bridge, server
  actions as thin adapters are the template's default.

### 5.8 Worker-triggered routes

Cron-style triggers ("send due", "sync", "expire") live under
`/api/v1/worker/<job>` and are REST only by design: no screen, no tool. In the
manifest they carry `trigger: "worker"`, `screen` and `mcp` excluded with a
reason, and the scopes the job needs. `openMachineDoor` accepts only a WORKER
key of this Lab (`via === "api-key"`, `kind === "worker"`): a USER key, an
on-behalf token or an organisation agent gets `403 worker_only`. The service
sees `actor.door === "worker"` and audits as System. The parity test enforces
the path prefix and the excluded MCP door. Example:
`POST /api/v1/worker/expire-notes` (`expireNotes`), scheduled by
`ops/cron/expire-notes.sh`. A worker route that deletes is a dry run unless
the body says `"dryRun": false`; the scheduled caller sends that explicitly
and a unit test feeds its exact body through the route. A scheduled worker
route is a scheduled job: its `runJob` name goes into `SCHEDULED_JOBS`, and
`tests/unit/jobs.test.ts` fails for a worker route that is not listed.

## 6. Tenant export

`GET /api/platform/export?organisationId=<uuid>` — `X-API-Key` against
`PLATFORM_EXPORT_KEY` in constant time; unset key = `503 EXPORT_NOT_CONFIGURED`;
unknown organisation = `200` with `entities: {}`; echoes the requested id;
`Cache-Control: no-store` everywhere; every tenant table included
(`tests/unit/platform-export-coverage.test.ts` enforces it against the schema).

`GET /api/platform/brain-status?organisationId=<uuid>` uses the same key and
rules. It is read-only and serves the contract check (section 4a).

## 6a. Tenant deletion

`DELETE /api/platform/organisation?organisationId=<uuid>&runId=<uuid>` — the
counterpart of the export. `X-API-Key` against `PLATFORM_DELETE_KEY` in
constant time. It is its OWN key and never falls back to the export key; unset
key = `503 DELETE_NOT_CONFIGURED`. Unknown organisation = `200`, `ok: true`,
every item `skipped`. Echoes the requested id and the `runId`.

The answer is `{ source, organisationId, runId, ok, items, failures }`. Each
item is `{ store, target, action, itemCount, outcome, detail }` with `outcome`
one of `success | skipped | failed`; the platform copies the items into its
deletion log unchanged.

`DELETION_PLAN` in `src/server/services/platform-delete.ts` is the one place
that decides, table by table: `delete`, `anonymise` or `retain` (the last two
with a written reason). `tests/unit/platform-delete-coverage.test.ts` enforces
it against the schema for EVERY model, child tables included; a table that
belongs to no organisation goes into `GLOBAL_TABLES` with a reason. Files and
other stores outside the database are removed in `eraseExternalStores` after
the commit and reported as items of their own.

## 6b. Person deletion

`DELETE /api/platform/member?organisationId=<uuid>&userId=<uuid>&toUserId=<uuid>&runId=<uuid>`
erases ONE Suite user from this Lab inside one organisation (the Suite's
"Delete my profile"). Same key and auth as 6a (`PLATFORM_DELETE_KEY`, no new
variable, no fallback), all four ids uuids, `toUserId` (the organisation's
owner, the successor) different from `userId`. Same answer as 6a plus
`userId`. An unknown organisation or person is `200`, `ok: true`, every item
`skipped`.

The rule: what is personal to the person is erased; what they shared with the
organisation stays and is reassigned to `toUserId`; afterwards no row with
their user id remains except anonymised evidence rows. `PERSON_PLAN` in
`src/server/services/platform-delete-member.ts` lists every (table, column)
that can hold a Suite user with `delete_rows`, `reassign`, `anonymise` or
`not_personal` (reason required). In the template: a `Note` owned by the person
is deleted when `PRIVATE` and reassigned when `COLLECTION`/`ORGANISATION`; a
`USER` API key they created is deleted, a `WORKER` key keeps working and loses
its creator. `tests/unit/platform-delete-member-coverage.test.ts` parses the
schema and fails when a user-looking column (`userId`, `ownerId`, `email`,
`...ByUserId`, `...ById`) has no entry. Every statement carries the
organisation AND the user. Files that belong only to the person are erased
BEFORE the transaction; a failure there leaves the database untouched.

People who are not Suite users (guests, signers, visitors, leads) are the
customer's data subjects. Their erasure is the customer's request to us,
handled per Lab, and is not part of the profile deletion.

## 7. Operations

- Docker Compose on the Playground, one project per environment, ports on
  `127.0.0.1`, images tagged `:latest` (production) and `:staging`.
- Thin `ci.yml` calling `beyondles-ai/beyondles-ci/quality-gates@v1`, job
  name literally `Quality Gates · app`, HARD gates TYPE/BUILD/LINT, plus
  `npm run check:frame`.
- Deploy scripts in `ops/deploy/` (copied to `/opt/scripts/` on the host).
- `GET /api/health` answers without a database and reports the door state.
- Two languages (`messages/de.json`, `messages/en.json`), same keys, checked. The language comes from the Suite setting via the
  `NEXT_LOCALE` cookie, default English; no language switcher in the Lab.
  German uses the formal "Sie", never "du" or the informal plural "ihr" (checked, section 3a).
- Beyondles icons in `src/app/`; "Back to Suite" in the topbar of the shared frame (section 3a).

## 7a. Lab learnings built in (Masoud, 30.09.2026)

Each rule below cost a real incident in an earlier Lab. The template makes
it true by construction; `npm run check:frame` and the unit tests keep it so.

- **Every job ends with one line and an exit code.** Jobs run through
  `src/server/jobs/run-job.ts`: one line
  `job=<name> status=complete|incomplete counts=…` (counts, never ids), exit
  1 when incomplete. Run one with `npm run job -- <name>`; on the server from
  the host's cron:
  `docker compose ... run --rm --no-deps toolchain npm run job -- retention`.
  check-frame fails on an empty `catch {}`, `.catch(() => {})` and `|| true`
  in `src/`, `scripts/`, `ops/`, `mcp/`, `docker/`.
- **Report before the first nightly job.** Every run of every job reports to
  the platform's reporting desk through `runJob` (section 7b): `ok` or
  `failing`, never a mail from the Lab. Every run writes
  `job_runs.lastSuccessAt`; each job in `SCHEDULED_JOBS`
  (`src/server/jobs/heartbeat.ts`) declares its window, its interval and
  whether it protects data, and that is what its check tells the desk. The
  `heartbeat` job no longer mails; it reports every job that missed its
  window (or has never run once its first window has passed,
  `lastStatus = pending`) as `failing` under the job's own check, next to the
  desk's own dead-man.
- **Deletion guards.** `src/server/jobs/deletion-guard.ts`: empty input
  stops, more than 10 % of a table in one run stops (`*_MAX_SHARE`; for
  retention, 10 % of the rows not yet redacted), and a
  dry run is the default: only an explicit `false`/`0`/`no`/`off` is real,
  `true`/`1`/`yes`, a typo or an empty value are dry.
- **Retention.** `src/server/retention/registry.ts` lists every tenant table
  with personal data (columns, period setting, default) or says why a table
  has none (a test compares it with the export's tenant tables). The nightly
  `retention` job redacts with the guards above. A redacted row cannot be
  written back: the database trigger of migration 0003 refuses it, the
  service answers `conflict` first (`redaction.ts`), and `tests/db` proves it
  on a real Postgres. `npm run docs:retention` writes the privacy-note lines
  to `docs/RETENTION.md`.
- **Migrations run in CI.** Job `Migrations · postgres` applies every
  migration to an empty Postgres, checks schema and migrations agree, and
  runs `tests/db`. Make it a required check next to `Quality Gates · app`
  (a ruleset setting, done by a human). No Windows job: nothing in the
  template is OS-specific; a Lab with a Windows part adds one for it.
- **Contract test per platform edge.** `npm run contract:check`
  (`src/server/jobs/contract-edges.ts`) makes one real, cheap call per edge
  against staging: door `/api/llm/complete` and `/api/media`, Suite
  `auth/me`, the export key and the memory door (`brain-memory-recall`,
  section 4a, asked through the Lab's own `/api/platform/brain-status`). Daily via
  `.github/workflows/contract-check.yml`; a missing setting fails, it is
  never skipped. The repo secrets it needs are listed in that file and are
  set by a human.
- **Simulation with a judge before handover.** `npm run simulate [-- N]`
  (default 20), see `docs/SIMULATION.md`. Not in CI (costs money).
- **Locale.** `tests/unit/locale.test.ts` checks every key the UI uses exists
  in de and en. Dates are stored as ISO `YYYY-MM-DD` (`src/lib/dates.ts`);
  formats whose day/month order is a guess are refused.
- **Docs are generated or dated.** Every file in `docs/` has a
  `Checked on: YYYY-MM-DD` line or a `<!-- GENERATED` marker. One open-items
  file: `docs/OFFEN.md`. The handover uses `docs/HANDOVER.md`, whose
  `## Not tested` section is mandatory.
- **No provider keys, one key per purpose, pinned images.** check-frame fails
  on provider key names and on `PLATFORM_LLM_*` outside `src/lib/platform/`;
  AI calls carry `{ useCase, level }` or `{ model, fallback }`, never a key.
  Each key has one job: `PLATFORM_API_KEY` (calls to the platform),
  `PLATFORM_EXPORT_KEY` (platform reads the export), `PLATFORM_DELETE_KEY`
  (platform deletes), `PLATFORM_REASSIGN_KEY` (platform hands a leaver's
  objects over and revokes the leaver's keys; the third part of the Lab's
  `EXPORT_SOURCES` entry, `name=baseUrl|exportKey|reassignKey`), worker API
  keys (schedulers). Third-party images in
  Compose, CI and the Dockerfile are pinned by digest; check-frame warns on
  an unpinned one.

## 7b. Alerting

The binding rules are in beyondles-ops `docs/alerting.md` (levels, grace
periods, dead-man, who gets a mail); this section is how a Lab follows them.

- **One helper.** `reportOps()` in `src/lib/platform/ops.ts` calls
  `POST /api/v1/ops/report` of the platform with the Lab's own service key
  (`PLATFORM_API_KEY`). Every check is `<LAB_KEY>.<area>.<name>`
  (`opsCheckKey`), because a Lab key may only report its own checks. The
  environment comes from `ON_BEHALF_ISSUER` (else the platform address);
  unknown counts as staging, and staging never mails. The helper never
  throws: a desk that is down is logged as `ops_report=failed` and the
  caller goes on.
- **Emergency path.** When the desk is not there (404 before the platform
  release that brings it, 503 `OPS_DESK_UNAVAILABLE` / `OPS_NOT_MIGRATED`, or
  no answer) a level 1 or 2 FAILURE goes out through the platform mail door
  as before: purpose `<lab>.ops-alert` (level 1 `<lab>.retention-alert`), to
  `OPS_ALERT_EMAIL` (default alerts@beyondles.ai), booked to
  `OPS_ALERT_ORGANISATION_ID`, one idempotency key per check and hour. Once
  the desk exists, the mail door turns such a mail into a desk report. Keep
  both settings in the server `.env`; without the organisation the path is
  off and logs `ops_fallback=failed`. A Lab never mails staff about operations itself
  (business mails such as a new submission are not alerts and keep their
  own recipients).
- **Jobs.** `runJob` reports every run as `<lab>.job.<name>`: level 1 for a
  job with `protectsData` (retention, erasure, export, backup), else level 2
  with a grace of three runs (3 × `intervalMinutes`), at most one day (daily
  and weekly jobs: 1440 min); `expectEveryMinutes` is the job's own
  `expectEveryMinutes` (set it to 2 × interval + 10 for jobs that run every
  few minutes) or else its `windowHours` × 60. A job that is not in `SCHEDULED_JOBS`
  (run by hand) reports level 3. Notices that are information, not a fault
  (items waiting for a person), are level 3 with `state: "info"`.
- **Contract check.** `<lab>.contract.check`, level 3: it runs against
  staging, so it is status for the Monday report.

The mandatory checks of every Lab (one row per Lab in beyondles-ops
`docs/alerting-coverage.md`):

| Check | Level and grace | Where it comes from |
|---|---|---|
| Public reachability in production | L2, 10 min | outside the Lab (server probe, beyondles-ops) |
| Production deploy | L2, 16 min | the labs server's deploy cron via `alert-mail.sh` |
| Every scheduled job | L2, 3 runs (L1 for data-protection jobs); dead-man from its window | `runJob` and `SCHEDULED_JOBS` |
| Worker alive, if the Lab has a worker | L2, 15 min | `reportOps` from the worker loop (`<lab>.worker.alive`) |
| Database backup ran | L1, dead-man 26 h | the labs server's backup script via `alert-mail.sh` |
| Contract check | L3 (staging) | `scripts/contract-check.ts` |

- **Shell scripts and the alert client.** Every call of `/opt/scripts/alert-mail.sh`
  in a script under `ops/`, `scripts/` or `docker/` (directly, or through a
  variable such as `"$MAILER"`) passes `--check`, `--environment` and
  `--level`. A `--resolve` or `--status` call carries them too. Without
  `--environment` the client cannot tell staging from production and without
  `--level` it files level 1: on 28.11.2026 LeadLab's staging cron failures
  were filed as production level 1 alerts. A staging script passes
  `--environment staging --level 3`. `npm run check:frame` (block 17,
  `scripts/support/alert-calls.mjs`) fails on every call that lacks one. A
  script that reports through the Lab's own job frame (`runJob`,
  `reportOps`) never calls the client and is not affected.
- **Remedy.** Every check a Lab adds needs a line in
  `beyondles-ops/etc-beyondles-ops/remedies.conf`: a `beyondles-ctl`
  operation or `person "<why>"` (beyondles-ops `docs/remedies.md`). A job
  may only get a `job-run` remedy if a second run that overlaps the cron run
  is harmless: it sends nothing twice to anybody outside, charges nothing
  twice and creates no duplicate records.

**Release step.** After every production deploy,
`GET /api/v1/ops/checks?environment=production` (read key) must list the
Lab's `<lab>.job.*` checks after their first runs. A 400, 403 or 409 from the
desk in the job log (`ops_report=failed ... code=...`) is a bug in the Lab's
reports and is fixed before the release.

**A Lab is not ready for release while a mandatory check is missing.** A new
job goes into `SCHEDULED_JOBS` before its first cron line; `npm run
check:frame` (block 16) fails when a scheduled job does not run through the
job frame, and `tests/unit/jobs.test.ts` fails when a runnable job is not
scheduled.

## 8. What the frame does NOT do

It does not write your product. Replace `Note` with your objects, keep the
three container columns, add each function to the functions manifest with
its route and tool (or a written exclusion), add every new tenant table to
the export. `npm run check:frame` and the unit
tests tell you when you drifted.

## 9. What the customer sees (learnings of November 2026)

Each rule below comes from a real case in a running Lab (mostly AdvisorLab,
the reference for every point). Sections 1 to 8 keep their numbers; these
are new.

### 9.1 Usage: one percentage of the package, never money or tokens

Decision of the company (2026-11-20): Beyondles sells business software at
one total price. AI cost is not passed through and never displayed.

- A Lab shows usage ONLY on its start page, as the ONE percentage it gets
  from the Suite: `GET <suite>/api/platform/usage-status` with the caller's
  Suite cookie (`src/lib/suite-usage.ts`, `fetchSuiteUsage`; 4 s time limit,
  answers cached one minute per token, failures never cached).
- Three outcomes, kept apart: `ok` (show the percentage), `hidden` (401/403:
  the Suite shows the figure to owners and admins only; an unlimited package
  has no percentage), `unavailable` (no answer, an error, an unreadable body).
  A failed call is shown as "not available", NEVER as 0 %.
- The answer carries `periodStart` and `periodEnd` (the organisation's
  BILLING period, ISO, end exclusive). They are carried through; the tile
  names the billing period and its last day, never a "month"
  (`src/lib/package-usage-view.ts`, texts `dashboard.usage*`).
- The template's start page (`src/app/(app)/page.tsx`) has the tile as its
  default element. Keep it there and nowhere else.
- No cost, no token count and no euro amount on any screen, in any `/api/v1`
  answer or in any MCP tool result. Internal cost booking and caps the
  customer sets (a daily ceiling, a maximum answer length) may stay.
- Refusals of the AI door because the package is used up: section 4.1.
- **Checked by** `npm run check:frame`, block 15, as WARNINGS: a field of the
  three doors (`src/server/schemas`, `src/app/api/v1`, `src/lib/mcp`) or a
  message key named like cost, euro, cents or token counts, and a message
  text with a euro amount or tokens (rule in
  `scripts/support/customer-surfaces.mjs`). Names of caps (`max...`,
  `...Limit`, `budget...`) are not flagged. A warning, not an error, because
  a Lab whose product is about money (personnel cost, postage, funding)
  names it legitimately; a human decides each one.

### 9.2 Show only what is released

- A Lab never renders a link, tile or name of a product the organisation
  does not have or that is hidden for it, not even greyed out.
- "Beyondles HorAIzon" is always written in full and can be hidden for an
  organisation. While it is hidden, no text may name it or its agents. The
  Suite says so in `GET /api/auth/me`, `organisation.horizonHidden`
  (beyondles-suite `lib/organisation-view.ts`, wording rules in
  `lib/horizon-wording.ts`). A Lab that names Beyondles HorAIzon anywhere a
  customer reads reads that field and treats a missing field as "do not
  name it".
- Lists show only what the organisation has (9.6).
- Where the template already does it: the shared frame shows only the Suite
  (`src/components/app-shell`, no product switcher), the organisation
  settings link only for organisation owners and admins
  (`src/lib/frame.ts`, `isOrganisationAdmin`), the Lab's settings only for
  its admins (`src/lib/lab-nav.tsx`). The template names no other product to
  customers. Machine-facing texts (tool descriptions, the door contract) are
  not customer surfaces.

### 9.3 Mail in the customer's name

- A Lab that sends mail to the customer's OWN customers (a confirmation, a
  notice) offers an optional "Sender address" per sending unit (an advisor,
  a campaign, a booking page), with the hint `mail.senderEmailHint` that says
  where the domain is confirmed: Beyondles Suite, Organisation settings, AI
  and sending.
- It passes that address as `from` to the platform mail door WITHOUT
  `strictFrom`. The door sends from it once the domain is verified for the
  organisation and until then as "<name> via Beyondles" with Reply-To set to
  that address (platform-api `src/mail/send.js`, `resolveSender`). The door
  checks the domain; the Lab checks only the format and refuses an invalid
  address instead of storing or dropping it. An invalid STORED value reads
  as "none", so one typo never stops a mail.
- Helper: `src/lib/platform/customer-mail.ts` (`senderEmailField` for the
  zod schema, `parseSenderEmail`, `readStoredSenderEmail`,
  `customerMailFrom`, `sendCustomerMail`), tests in
  `tests/unit/customer-mail.test.ts`. The template sends no customer mail
  itself, so nothing calls it yet.
- Mail is deliberately NOT gated by the package stop: a booking confirmation
  must arrive even while AI is paused.
- For the Suite to show the mail-domain section for the Lab, its key must be
  in `SENDING_LAB_KEYS` (beyondles-suite `lib/admin-settings-nav.ts`).
- Reference: AdvisorLab `settings.sender.email` (PR #206).

### 9.4 Erasure by the customer

- A Lab that stores personal data of the customer's own visitors, contacts,
  guests or leads lets an owner or product admin erase, from inside the
  Lab and on all three doors: ONE record, and EVERYTHING of one person (the
  identifier, for example the e-mail address, goes in the request body,
  never in the URL or query string).
- Who may: a person who sees the container AND owns it or is a product admin
  of the Lab. An edit right is not enough. Refused: worker keys, credentials
  without a person, and every agent (also a private agent acting in its
  owner's view). The same function hides the button and refuses in the
  service: `mayEraseSubjectData` / `erasureRefusal` in
  `src/lib/subject-erasure.ts` (uses `Actor.agentLevel`). In the service,
  `not_visible` answers `not_found`, the other refusals `forbidden`.
- One audit line per erasure, after it, with counts only
  (`erasureAuditDetails`, which throws on anything that is not a count):
  never the address, a name or a text.
- A second call erases nothing and counts 0. Ask before erasing and say what
  happens (9.6); the action is `destructive` with its own scope.
- This is the customer's own erasure. The profile deletion of a Suite user
  (6b) and the tenant deletion (6a) stay separate.
- Reference: AdvisorLab `mayEraseVisitorData` (`src/lib/permissions.ts`),
  `src/lib/operator-erasure.ts`, `POST /api/v1/contacts/erase`,
  `DELETE /api/v1/conversations/{id}` (PRs #196, #197).

### 9.5 Looking at what an AI feature knows

- If a Lab feeds a knowledge store in The Brain that The Brain's own
  interface does not show (a brain of the Lab's own kind, such as an advisor
  brain), the customer must be able to look at that knowledge from inside
  the Lab, read-only: list, search, a topic filter, paging, and an honest
  count (say "more than N" when the window is full).
- Same access as managing that knowledge; one function on all three doors.
- Reference: AdvisorLab PR #208, `src/lib/knowledge/browse.ts` and
  `src/lib/platform/brain-browse.ts` (why The Brain's dashboard browse route
  cannot be used and how the canonical `output` function is paged instead).

### 9.6 Wording and states

Wording (every customer text, German and English, in `messages/`):

- German uses the formal "Sie" (3a). Short everyday sentences. No IT
  jargon: say what is meant ("the address of the page", not "URL").
- No dash as punctuation (" – ", " — ", " - " between words): two sentences
  or a comma. No arrows ("→", "->") in prose: say it in words.
- English alongside German, same keys, same meaning.

States (every page):

- Loading, error with a way to try again, empty, and no access. The frame
  gives the patterns (`PageState`, `error.tsx`, `/kein-zugriff`, 3a).
- Every destructive action asks for confirmation and says what will happen
  ("Deletes the note for everybody who can see it").
- Feedback appears next to the action that caused it, not only at the top
  of the page.
- A group of permissions is offered as plain levels (for example "View",
  "Edit", "Manage") with the details on demand, not as a wall of tick boxes.
- Lists show only what the organisation has (9.2).
- **Checked by** `npm run check:frame`, block 15, as WARNINGS: a dash used as
  punctuation or an arrow in a message text. The rest is the review
  checklist in `docs/BUILDING.md`, section 2.

### 9.7 Notifications for members (Dev #474, 2026-11-30)

Decision of the company: ONE notification system for the whole platform. An
internal event of a Lab ("something happened that a signed-in member should
know") goes through the platform's notification door. The person sees it in
ONE bell, the same in every product and Lab, and sets everything in ONE place:
the Suite profile, area "Notifications" (channels e-mail and browser push per
product and type, quiet hours, one extra notification address). The contract
is platform-api `docs/notify.md`, Part B.

What belongs here, and what never does:

- **Through the door:** internal events for signed-in members of the
  organisation (a job failed, a connection broke, something waits for your
  approval, an import finished).
- **Never through the door:** anything for people outside the organisation
  (guests, signers, subscribers, visitors, leads, the customer's customers,
  see 9.3), system mails (sign-in, verification, security, invitations,
  contract documents, organisation deletion, package used up), operator and
  staff alerts (the reporting desk, 7b), mails to an address configured on an
  object (an owner copy address), and anything with an attachment.

The pieces the template brings (the frame owns them, a Lab does not edit
them):

- **The shared module** `notifications`, generated into
  `src/lib/notifications/` (`core`: `notify()`, `notifyDedupeKey()`,
  `checkNotificationChannels()`, `registerNotificationTypes()`; `next`: the
  route factory). Never edited here.
- **The bell.** `src/app/(app)/layout.tsx` passes `notifications={{}}` to
  `AppShell`, which renders the bell in the topbar. A Lab never builds a bell,
  a badge or an inbox page of its own and never puts one into `headerActions`.
- **The route** `src/app/api/platform-notifications/[...path]/route.ts`: a
  same-origin proxy (the browser never calls the platform). It reads the
  person's token with the Lab's own reader (`getAuthToken`), so a product key
  alone never reads someone's inbox. The settings routes are not mounted: they
  exist in the Suite only, and the bell links to them. `src/middleware.ts`
  lists the path as public, because the route answers 401 itself and a redirect
  to the Suite login would break the bell's background fetch. It is a frame
  service in the functions manifest, not a function of the Lab.
- **The type list** `src/lib/notification-types.ts`: ONE file with every type
  the Lab sends. It carries `definitionVersion` and `definitionHash`; a change
  raises the version by 1 and `npm run notifications:hash` rewrites the hash
  (`tests/unit/notification-types.test.ts` fails otherwise). The hash also changes
  with `npm run rename`, because the type keys carry the Lab key: run the
  script once after it. The list is registered at the door on every start of
  the web process (`src/instrumentation.ts`, never the worker route); a send
  with a type that is not registered is refused. The template ships one
  placeholder type (group `example`); a real Lab replaces it, `check:frame`
  fails a Lab that still has it. It lives next to `src/lib/` and not in
  `src/lib/notifications/`, because the sync owns that folder and deletes
  every file in it that is not part of the module.
  A Lab with no internal member event deletes the list, its test and the
  registration in one commit (the type list must have at least one type); the
  bell stays. The registration is the block `if (process.env.NEXT_RUNTIME ===
  "nodejs") { ... registerNotificationTypes ... }` at the end of
  `src/instrumentation.ts`. This is the ONE edit of a frame file that
  `CLAUDE.md` section 1 allows; deleting only the file breaks the build (the
  dynamic import) and block 19 of `check:frame`.

The rules for a sender:

1. **Only through `notify()`.** Never your own `fetch` to the door, never ntfy
   (the operator's channel), never `web-push`, never a service worker (browser
   push lives on the Suite origin only), never Resend or `sendMail` for an
   internal member event.
2. **Always a `dedupeKey`**, built from the event with `notifyDedupeKey()`, from
   ids only: `"<object id>:<event>[:<occurrence>]"`, never from the time of
   sending, names or free text. The door delivers the same key at most once per
   person for 90 days, so a retry is harmless.
3. **Both languages.** `texts: { en: { title, body }, de: { title, body } }`,
   plain text, German with "Sie". The sender never knows the person's language
   and never picks a channel.
4. **Recipient = a Suite user id** and the organisation that OWNS THE OBJECT of
   the event. A person without a Suite user id is skipped before the call (log a
   line), never guessed, never replaced by the whole organisation. An
   organisation recipient names the roles `owner` and `admin` only.
5. **A link** is an absolute https address of a Beyondles product (usually a page
   of this Lab). Links to the connections workshop (`apilab`) are refused; link
   to the Suite page `/connections`. No secrets, codes or tokens in texts or
   links (`sensitive` is refused for people).
6. **A failure of the door never breaks the business action.** `notify()` never
   throws and returns a result. The action goes on. A sender whose event was
   retried before (a job that throws and runs again) keeps that retry for
   `unavailable` and `rate_limited` and sends again with the SAME key;
   `invalid` and `refused` are bugs: log, do not retry. Add a test "door 503,
   the event is retried, not lost".
7. **New types start bell only** (`email: false, webpush: false`). The door
   refuses `email: true` unless the type was an e-mail before and is on its own
   reviewed list; `webpush` is always false.
8. **Name types after the event** (`<lab>.<area>.<name>`): `contentlab.publish.failed`
   is right, `contentlab.publish.failed-3-times` is wrong.
9. **No notification settings in the Lab.** No switch screen, no per-person
   e-mail flag, no quiet hours, no extra address. A link to the Suite settings
   is the most a Lab may show. A switch that decides whether a FEATURE runs at
   all (organisation level) stays; the person's choice of channel does not.
10. **Staff is not a member.** Operational alerts go to the reporting desk (7b).

Checked by `npm run check:frame` block 19 (rule in
`scripts/support/notifications.mjs`, tests in
`tests/unit/notifications-check.test.ts`): the mandatory files, the shared
module in the manifest, `notifications` on `AppShell`, the public path, the
registration at start, the route without settings routes; and findings for
ntfy, `web-push`, a service worker or push subscription, an own call of
`/api/v1/notify`, a prisma model that looks like an own notification, inbox or
push-subscription table, and the template's example group in a real Lab.
`tests/unit/notification-types.test.ts` holds the type list (hash, names, texts,
bell-only defaults) and checks that every type a Lab sends is registered and
every registered type is sent; `tests/unit/notifications.test.ts` holds the bell
wiring and the route.
