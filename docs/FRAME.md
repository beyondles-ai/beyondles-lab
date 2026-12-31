# The frame — what every Beyondles Lab guarantees

Checked on: 2026-12-28

This template is the executable form of the Lab frame. A Lab built from it
passes `/lab-pipeline check` for everything that lives in the repo. The
binding operating description is `beyondles-ci/docs/SIDE-PROJECTS.md`; where
this file and that one disagree, that one wins and this template is updated.

This file is the one rule book of the frame. Sections 1 to 9 explain the
rules; section 10 lists every rule with its stable id, the reason, and what
enforces it (a block of `npm run check:frame`, a test, a CI job, or the
review). One strictness applies to every Lab, new or old: every block of the
frame check fails, the cosmetic ones too, and there is no waiver list. The
one closed exception is the list of migrations already applied with a
shared number (section 7, block 24).

## 1. Identity

- One name, lower-case, ending in `lab` (`src/lib/lab.ts`, `LAB_KEY`). It is
  repo, folder, Compose project, database role, subdomain, Suite `labs.key`,
  platform product key and platform service-key name.
- `npm run rename -- <name> "<Display Name>"` replaces it everywhere.
- **The Lab registers itself.** On every start `src/instrumentation.ts` calls
  `registerInBackground()` (`src/lib/platform/register.ts`): `POST
  /api/registry/self` with the Lab's own service key, body `{ name, kind:
  "lab" }` from `LAB_NAME` and, when the platform accepts the Lab's
  `NEXT_PUBLIC_APP_URL`, also `baseUrl`, `toolDoorUrl` and `toolDoorProtocol:
  "mcp"` (next item). The platform files it in its product registry, the
  Suite reads the registry and creates the Lab's release switch (`labs`,
  `enabled = FALSE`, `stage = 'beta'`). No platform migration, no Suite
  migration, no Suite list. **Every Lab carries the "Beta" label** on its
  Suite tile until Beyondles releases it as production-ready (decision 28 Nov
  2026); the label is switched under `/operator/labs`, per environment, and
  only by Beyondles (rule R3). It never blocks the start and does nothing
  without a platform door.
  What stays manual: the service key named exactly `LAB_KEY`, and releasing
  the Lab under `/operator/labs`. Protection and product-specific role names
  are set by a platform migration only. Fallback for a Lab that cannot
  register: the two migrations as before (platform `products`, Suite `labs`).
- **Which address the Lab sends.** An https address on `beyondles.ai` or a
  subdomain always. A loopback address (`localhost`, `*.localhost`,
  `127.0.0.0/8`, `[::1]`, http or https) only when `PLATFORM_API_URL` is a
  loopback address too: a platform on a server refuses it with a final 400, a
  platform on your machine accepts it with `PLATFORM_ENVIRONMENT=local`. Every
  other address is left out, and the start logs one line that says why. The
  Lab is then listed by name without a tool door; an address stored earlier
  stays. So a Lab on your machine against `api-staging` still writes its
  display name to the staging row, and a new Lab key gets a new row there.
  `host.docker.internal` and Compose service names are not loopback: as the
  Lab's own address the platform always refuses them, and a platform reached
  by such a name does not count as local.
- **A Lab works on its own** (rule R1). It delivers its result from start to
  finish with its own screens, jobs and the platform door. An agent in
  Beyondles HorAIzon may use it through the MCP door; it is never a
  precondition. The test: an organisation without a single agent switches the
  Lab on and gets its result.
- **No special logic per Lab** (rule R2). Access, The Brain, the doors, jobs
  and alerts work the same way in every Lab, through the frame files.

## 2. Sign-in: the Suite is the only login

- No password form, no registration, no own session lifetime. No route named
  `login`, `signin`, `sign-in`, `register`, `registration`, `signup`,
  `sign-up`, `forgot-password` or `reset-password`, no `next-auth`,
  `@auth/core`, `bcrypt`, `bcryptjs`, `argon2` or `passport-local`, no
  `CredentialsProvider`, no `ALLOW_LOCAL_*LOGIN` setting (block 28).
- The Lab reads the Suite's sign-in cookie (`platform-auth-token`, named per
  environment, next item) and asks
  `GET <NEXT_PUBLIC_PLATFORM_URL>/api/auth/me` (`src/lib/auth.ts`). Each
  environment asks ITS OWN Suite. There is no production fallback anywhere:
  the middleware answers 503 and Compose refuses to start without the
  variable, and where a page is rendered without it all the same
  (`suiteBaseUrl` in `src/lib/suite-url.ts` answers `null`), the links into the
  Suite are left out or lead nowhere. Block 6 fails a literal
  `beyondles.ai/api/auth/me`, a concatenation that builds it, and a
  production fallback such as `?? "https://beyondles.ai"` in `src/`, `mcp/`
  and `scripts/`.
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
  Block 28 fails a session cookie named by hand in `src/` (a quoted
  `platform-auth-token`, `platform-refresh-token` or `platform-session-hint`,
  with or without a suffix, or a cookie header built in a template string);
  comments, unit tests and `src/lib/session-cookies.ts` itself pass. Block 1
  requires the helper and its test, block 18 pins the helper.
- **No address from the request** (block 29). The sign-in callback base is
  `NEXT_PUBLIC_APP_URL` only; without it the middleware answers 503 and
  Compose refuses to start the `app` service. Code in `src/` never reads
  `.nextUrl.origin`, `new URL(request.url).origin`, the `host`,
  `x-forwarded-host` or `x-forwarded-proto` header, and holds no
  `http://localhost`, `http://127.0.0.1` or `http://0.0.0.0` string literal
  (comments are not read). An outside address that is configured or stored
  is not request-derived and passes. The one exception is the documented
  in-container self-call default of `src/lib/mcp/server.ts` (section 5.7), and `src/lib/request-host.ts` may read the plain `host` header to recognise a verified customer domain (section 7c, check 35f). A
  request can name any host; an address built from it sends people and
  tokens wherever the caller wants.
- **No login address without the platform URL.** Without
  `NEXT_PUBLIC_PLATFORM_URL`, `loginUrl()` returns no address and
  `requireSession` throws the configuration error; there is no fallback to
  the production Suite.
- **Public paths match whole segments.** The middleware's public paths
  (`/api/health`, `/api/v1`, the icons, ...) match the path itself or a path
  below it, never a longer name: `/api/v1x` and `/api/healthx` need a
  session.
- **Identity is the Suite user id** (rule R10), never an e-mail address. Ids
  are compared lower-case. An e-mail changes and can be shared; the user id
  cannot.
- `organisationId` comes from the confirmed token, never from the answer body,
  never from a request. Empty or non-uuid = reject. A platform answer for a
  different organisation than the token is refused (`src/lib/rbac.ts`).
- **The first visit is safe under parallel requests.** A page load fires many
  requests at once; for a new person or organisation each sees "no row" and
  creates it, and the database refuses all but one (Prisma P2002). Every
  create-if-missing of a mirror row (organisation, and in a Lab its user or
  membership rows) runs through `createIfMissing()` from `src/lib/rbac.ts`:
  a lost race counts as success, every other error is thrown. Test:
  `tests/unit/ensure-organisation.test.ts`.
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
3. **The access list of the thing:** every top-level object has an owner (a
   person, or a place whose managers stand in) and a list of entries: a
   person, a team, the whole organisation, a machine, or everybody with the
   link. Each entry has a level: `see`, `use` (does something that costs or
   goes out) or `change`; the owner stands above. One rule reads the lists,
   `src/lib/platform-client/core/access-list` (generated from
   beyondles-shared), and every door asks it with the same `actor.caller`.
   The local fallback context applies only while the platform door is NOT
   configured; once it is, the platform's "no" is final.

How the example object uses it, and every Lab after it:

- **Which things carry a list** stands in the Lab-owned
  `src/lib/access/registry.ts`: table, title column, link, the thing it lies
  in, who may stand on the list and how high. The groups only this Lab knows
  (its own roles) stand in the Lab-owned `src/lib/access/lab-principals.ts`, the
  names of those that machines carry in `src/lib/access/machine-groups.ts`.
- **One thing:** `requireThing(sql, caller, type, id, level)` from
  `src/lib/access/load.ts`. It loads the thing together with the one it lies
  in. Not visible answers 404, visible with too low a level 403.
- **A list, a search, a count, an export:** `whereAccess(...)` inside
  `AND: [...]`, never spread into the `where` (block 31), and `listPlan` for
  long lists.
- **A new thing:** `ownershipOfNew` (`src/lib/access/ownership.ts`) says whose
  it is, from the verified caller; `writeThing` writes it in the same
  transaction as the row. Only the Lab's own service may name a person
  (`forPersonUserId`, `askedBy`; `docs/ACCESS-LISTS.md`), never from a body.
- **Who sees a thing is changed in the share dialog only**, by a person at the
  screen, through `/api/access`. No service, key, chat or run changes a list.
- **A thing inside a thing** (a section of a note) follows the list of its
  parent until it gets its own. The trash and a lock of the parent hide it in
  both cases.
- **Deleting is the trash.** `change` moves a thing there; its owner restores
  it, erases it at once (`/trash`), or the nightly job does after 30 days.
- **The screens** stand in `src/components/access/` (frame files): the button
  "Access", owner names in lists, the locked page and the trash, for every type
  of the Lab. The trash page passes `trashTypes()` to `TrashList`, and
  `lab-nav.tsx` shows the trash only when `hasTrash()` says so. The Lab's own
  refusal codes go in as `extra` of `errorKeyOf` and as `refusals` of the button
  and the trash.
- **The link of a thing** is built on `NEXT_PUBLIC_APP_URL` only, with no
  default: without a usable address there is no link in a message, never one
  into production (`tests/unit/thing-links.test.ts`).
- **A link of a notice opens the dialog** (`?access=requests` or
  `?access=consent`) through `useAccessLink`
  (`src/components/share/access`, `tests/unit/access-link.test.ts`). The button
  "Access" uses it. A Lab with a page of its own for a thing that opens the
  dialog itself has to do the same: block 31 fails a file outside
  `src/components/share` that renders `<AccessDialog>` without the call. A
  dialog rendered under another name it cannot see.
- **The link of a thing that is opened in the Suite** is that one address; only a
  path gets `NEXT_PUBLIC_APP_URL` in front (`tests/unit/thing-links-suite.test.ts`).
- **The locked page** says that a thing exists only to somebody whose way
  there proves it: a signed link or a thing he may see. Everybody else gets
  the not-found page, the same as for an unknown address. Title, owner and
  counts of a thing a person may not see never leave the server.
- **A public page** (`/p/<id>`) shows a thing whose list says "everybody with
  the link". No entry, trash, lock and an unknown id answer the same 404, and
  the page names neither the owner nor the list. Being public is never
  inherited: a thing inside a public thing is shown only with a public entry of
  its own, and otherwise the page does not even say that it exists. Two frame
  files carry this: `src/lib/access/public-switch.ts` (`openToPublic` and
  `publicParts` for the page, `switchPublic` for the Lab's own column) and
  `src/lib/access/public-follows.ts` (`publicFollows` for the registry: the entry
  goes, the column goes off). How to use both: `docs/ACCESS-LISTS.md`.

- **People who are not asking right now** (`src/lib/access/people.ts`, frame
  file): `personsMay`, `principalMay`, `peopleBehind`, `whoHears`, and
  `callerOfStored` for the starter of a stored job (a person, a key of this
  Lab, or a member who came by an outside program or a Beyondles key).
  Services and jobs only:
  `tests/unit/parity.test.ts` refuses the import, and `ownJobCaller`, in a page,
  a route, an action or a browser file. The Lab writes `audienceSources`
  (`src/server/access/sources.ts`), and `CALLER_OPTIONS`, `ownJobCaller` and
  `organisationHasProduct` (`src/lib/platform/access.ts`).
- **After a slow or paid call** the right is asked again: `saveIfStill` before a
  result is saved or sent, `showIfStill` before it is only shown
  (`src/lib/access/load.ts`). How to use both: `docs/ACCESS-LISTS.md`.
- **Own rows that point at a thing** (a bookmark, a reminder, a draft) go through
  `visibleIds`, `blankHidden`, `filterId` and `requirePointable`
  (`src/lib/access/pointing.ts`, frame file): the row stays and does not say that
  a hidden thing exists. `probePointing` (`tests/support/pointing-probe.ts`)
  proves it.
- **Jobs and the trash.** A query without the access rule leaves out what is in
  the trash or locked (`NOT_HIDDEN`, `src/lib/access/jobs-wait.ts`), or its
  function stands with a reason in `SEES_HIDDEN`
  (`src/server/access/sees-hidden.ts`), the Lab's own list, read by the frame
  file `tests/support/hidden-check.ts`. `tests/unit/hidden-rows.test.ts` runs the
  check; a Lab takes this test along. How to use both: `docs/ACCESS-LISTS.md`.

How a Lab with the three old columns gets there: `docs/ACCESS-LISTS.md`.

- **The platform operator** (`src/lib/platform/operator.ts`, frame file). A
  function that counts for all customers calls `assertPlatformOperator(actor)`:
  an admin of this Lab, at the screen, in an organisation named in
  `PLATFORM_OPERATOR_ORGANISATION_IDS`. Empty = nobody, no fallback. Everybody
  else gets 404. In the manifest: `{ kind: "role", needs: "platform-operator" }`.
  A scheduled run calls `assertOperatorJob(actor, "<scope of this job>")`: a
  worker key of that organisation that carries the scope by name; full access
  (`*`), `read` and `write` do not count. It opens nothing that carries an
  access list. A Lab that needs it sets the variable on each server as a step of
  its release.
- **A member row is not product access** (rule R11). The Lab's own member
  mirror is for display only; who may use the Lab is the platform's answer of
  level 2, asked per request.
- **The list is filtered first** (rule R12): before any limit, page or
  sort, and in every search, related-items list, count and export too. A
  count or a "related" list that sees hidden rows leaks them.
- **Two organisations in every service test** (rule R57). Every service
  gets a test with a second organisation: a credential of organisation B
  cannot read, list, count, export, change or delete a row of organisation
  A, and a write takes `organisationId` from the actor, never from the body.
  The template's example is the test "two organisations" in
  `tests/db/doors.db.test.ts`; copy it for every object.

The wrappers (`src/lib/access/`, `src/lib/rbac.ts`,
`src/lib/platform-access.ts`, `src/lib/platform/access.ts`) are thin layers
over the shared access code in `src/lib/platform-client/` (generated from
`beyondles-ai/beyondles-shared`, checked in CI, never edited here). A Lab
never defines a name of that rule itself (`levelOf`, `whereAccess`,
`writeAccess`, and the old `canSee`, `canEdit`, `chooseContainer`), and never
imports the old rule (block 31): copied access code was the source of most
access bugs. Imports and calls pass, and so does a variable that holds a
status or the answer of the rule
(`const canEdit = can(thing, organisationId, caller, "change")`).
`/api/health` reports the door in the one vocabulary of every product: `ok`,
`local`, `unconfigured`, `off`.

People without access land on `/kein-zugriff`: the shared no-access page
(`NoAccess`, section 3a) with "Back to Suite" and, for the wrong account,
"Switch account". When the Suite is unreachable or the platform door is
missing, the same page shows the frame with the error state instead, because
"ask your admin" would be the wrong advice there. An organisation that is
`blocked` for the Lab (the Suite gate says no) gets its own text on the
shared page, `noAccess.titleBlocked` / `noAccess.bodyBlocked`: its admin
cannot switch the Lab on, so the default "ask your organisation admin" would
be wrong. The template's wording is neutral (open to selected organisations
only, contact the Beyondles team); a Lab may overwrite the two keys in its
own `messages/*.json`, both languages. `unavailable` keeps the error state.
The Suite tile points at `/`, which IS the app.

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
- **Never an id as a name.** A mirror row created from a token
  (`ensureOrganisationById`) takes the organisation's name when the verified
  check carried it (the Suite's answer for a registered Suite token,
  `organisationName` in `VerifiedBearer`; never an unverified claim), and
  otherwise holds the id as a placeholder. A later verified contact with a
  name fills it in (also on a read, which never creates a row); a real name
  is never overwritten with an id or a slug. Show a stored organisation name
  only through `organisationNameOrNull` / `organisationLabel`
  (`src/lib/organisation-name.ts`, frame file) with the neutral text
  `common.yourOrganisation` as fallback; `customerMailFrom` drops an id
  shaped sender name. Reason: customers' customers saw an id as the company
  name in a mail sender and on a public page.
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
- **The same language rules everywhere a person reads** (rule R13): mails,
  documents, PDFs, notifications and aria labels follow the formal "Sie" and
  the wording rules of 9.6 too, and German is written with real umlauts and
  "ß" ("für", never "fuer"). Block 7b reads the message files only, so the
  review checks the rest.
- **Page structure.** Every top-level page starts with `PageHeader` (kicker,
  two-tone title, one sentence, at most one primary action). Content uses
  `Panel`, `StatGrid`/`StatCard`, `StatusPill`, `PageState` and the classes
  `by-app-table`, `by-app-rows`, `by-app-btn`, `by-app-text-link`.
- **States.** No `src/app/(app)/loading.tsx` and no `src/app/loading.tsx`: a
  group-wide or root loading boundary turns `notFound()` into HTTP 200 instead
  of 404 (`check:frame` block 13 fails on both). The same holds for every
  `loading.tsx` in or above a page that calls `notFound()` (block 13 fails
  it too). The supported pattern for such a page: decide not-found and
  redirects first, then wrap only the slow part in
  `<Suspense fallback={<PageState variant="loading" />}>` (example:
  `src/app/(app)/notes/[noteId]/page.tsx`). A `loading.tsx` with
  `PageState variant="loading"` is fine next to a page (and its sub-pages)
  that never calls `notFound()`. `tests/unit/loading-states.test.ts` guards
  this in every Lab.
  `src/app/(app)/error.tsx` ("Try again", "Contact support"),
  `src/app/(app)/not-found.tsx` (`notFound()` inside the signed-in area),
  `src/app/not-found.tsx` (an address that matches no page: inside the frame
  for a signed-in person, never Next's unstyled 404), `src/app/error.tsx`
  (a failing layout),
  empty lists with `PageState variant="empty"`.
- **Look.** Light only: no dark mode, no `dark:` classes, no theme switch.
  Fonts Poppins (headings) and Inter (text) are bundled with the Lab through
  `next/font/local` (font files and their licence texts in `src/app/fonts/`;
  `src/app/layout.tsx` also sets `--by-app-font` and `--by-app-font-head` via
  `src/app/globals.css`). No `next/font/google`, no `fonts.googleapis.com`,
  no `fonts.gstatic.com` (block 20): a build that downloads fonts fails
  whenever that download fails. Colours, radii and the
  shadow only from the Beyondles names in `src/app/globals.css` (`canvas`,
  `card`, `line`, `heading`, `body`, `muted`, `brand`, `lavender`, status
  colours `ok`, `err`, `wait`); never Tailwind's default palettes, raw hex or
  colour functions (`rgb(`, `rgba(`, `hsl(`, `hsla(`, `oklch(`). This holds
  for the pages behind the login and their components (owner decision of
  2026-12-01). HTML mail templates, report renderers, embeddable scripts and
  widgets, and public pages rendered with inline styles are out of scope:
  they cannot read the Lab's stylesheet, so they carry literal colours.
  A customer's own brand colour is data, not a UI colour: a hex literal
  passed to `value`, `defaultValue` or `placeholder` of an
  `<input type="color">`, or held in a constant named like
  `DEFAULT_BRAND_COLOUR` that the file uses only in those props of an
  `<input>`, passes block 13. A hex in `className`, `style` or any other
  prop still fails.
- **No native browser dialogs.** No `confirm(`, `alert(` or `prompt(` (also
  as `window.`): they cannot be styled or translated and block the page. Ask
  inside the page instead (a confirmation step or a dialog in the Beyondles
  look).
- **Links that leave the Lab** (an `<a>` with a literal `http(s)://` address)
  open in a new tab with `target="_blank"` and a `rel` that contains
  `noopener`.
- **Checked by** `npm run check:frame`, block 13: the manifest entry, the
  layout rendering `AppShell` with its stylesheet, `NoAccess` on
  `/kein-zugriff`, no dark mode or theme switching, no default palette, raw
  hex, arbitrary colour or colour function in `src/` (generated folders and
  the theme mapping in `globals.css` excepted), no own "Back to Suite" link
  or text, no language switch, no `(app)/loading.tsx` or root `loading.tsx`,
  no native dialog, every external link with `target="_blank"` and
  `noopener`, and the root `src/app/not-found.tsx` with the styled,
  translated state. Block 20: no font download at build time.
  `tests/unit/app-shell-frame.test.ts` checks the layout and the Suite links.

## 4. The platform door

- No provider key, no mail key, no provider SDK. Text AI through
  `POST /api/llm/complete` (`src/lib/platform/llm.ts`), images and speech to
  text through `POST /api/media/image` and `/api/media/stt`
  (`src/lib/platform/media.ts`), embeddings through `POST /api/embeddings`
  (`src/lib/platform/embeddings.ts`), mail through `POST /api/mail/send`
  (`src/lib/platform/mail.ts`), all with `X-API-Key: PLATFORM_API_KEY`.
- **Only the door client calls the door** (block 27). The paths
  `/api/llm/`, `/api/media/`, `/api/embeddings` and `/api/mail/send` appear
  only in `src/lib/platform/`. Pages and layouts (`page.tsx`, `layout.tsx`)
  and read-only routes (a `route.ts` that exports only `GET` or `HEAD`) never
  import the paid clients `@/lib/platform/llm`, `@/lib/platform/media` or
  `@/lib/platform/embeddings`: a page view or a crawler must never cost an
  AI call. An AI function returns before the door call on empty input.
- **Connections** to a person's or company's accounts are asked through
  `connections()` (`src/lib/platform/connections.ts`, frame file; address
  `CONNECTIONS_URL`, of this environment only; a short on-behalf token, no key).
  `null` means "nobody can tell", never "gone"
  (`tests/unit/connections.test.ts`).
- **No provider anywhere** (block 4): no AI or mail SDK in ANY `package.json`
  of the repo (root, `mcp/`, others), no Google or Microsoft account SDK
  (`googleapis`, `@azure/msal-*`, `@microsoft/microsoft-graph-client`:
  connections to a person's accounts live in the Beyondles Suite only), no
  provider host in code, scripts, `ops/` or `docker/`, no provider key, also
  not as a commented-out assignment, and no assignment of a forbidden
  variable with a value in the docs.
- The Lab names what it needs, never a model: `useCase` (`general`,
  `writing`, `verification`, ...; `image` and `stt` on the media door) plus
  `level` (`economy`, `workhorse`, `frontier`). A model the CUSTOMER chose
  goes as `{ model, fallback }`. The old `tier` (`fast`/`balanced`/`best`)
  still works for existing callers of `complete` and is sent as
  `useCase: "general"` with the matching level (`TIER_TO_LEVEL`). The
  `useCase` and `level` names come from the door's own list, never a name
  the Lab invents (rule R14). No model id in code, scripts or `.env.example`
  (`gpt-`, `claude-`, `gemini-`, `mistral-`, `deepseek-`, `llama`, `veo-`,
  `imagen-`, `dall-e` and the like; block 26): models change on the platform
  without a Lab release.
- **Room for the answer** (block 25). A literal `maxTokens` or `max_tokens`
  is at least 1024: a small cap has returned empty or cut-off texts that
  looked like success. Ask for a short answer in the prompt instead.
- **Model output and outside text are data** (rule R15): never rendered as
  HTML, never followed as an instruction, and labelled as quoted material
  inside a prompt.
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
  answer means the stored vectors must be rebuilt: a job does that, the
  request never waits for it (rule R16).
- Purposes are `<LAB_KEY>.<action>` (`purposeFor`), stable forever.
- Retry only on 429/503 (`postDoor`), never after a timeout or a lost
  connection: a completion, an image or a transcription may already be
  billed. Between two attempts `postDoor` waits what the door asks for
  (`retryAfterSeconds`, or `Retry-After`; section 4.2), otherwise a short
  pause; a door that asks for more than 10 seconds is not asked again. The
  door's two refusals (below) are never retried, whatever the
  status. Embeddings are the exception (free, no side effect) and retry a
  network error too. This retry rule lives in `src/lib/platform/llm.ts`,
  which block 18 holds byte for byte to the template.
- **Streamed answers**: `streamComplete(request, onDelta)` in
  `src/lib/platform/llm.ts` (door `stream: true`, events `delta`, `done`,
  `error`). It never throws, returns the same result as `complete`, and
  `STREAM_CUT` when the stream ends without `done`. A stream is never
  retried. A Lab keeps no SSE parser of its own for the door; a 502 is
  never retried either (the provider may already have billed it).
- **Mail** (rule R17): every mail carries an `idempotencyKey`, and success is
  read from the status in the answer body, never from the HTTP status alone.
- **Background calls book to the customer** (rule R18). A job that calls the
  door books the call to the organisation it works for, never to a Beyondles
  organisation.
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
- **Never lose the person's input on a stop** (rule R19). A queued item stays
  queued and is picked up again once the package allows it; a message the
  person typed stays in the form or in the store. No default text replaces
  the AI answer.
- Do not log the refusal as an error that pages somebody; it is an expected
  state of the organisation.

### 4.2 When the door is busy

The platform answers `503 QUOTA_BUSY` when it could not reserve the call in
time (card #498). Nothing ran and nothing was billed, and the answer names
how long to wait (`error.details.retryAfterSeconds`, about 5 seconds).

- `postDoor` already waits that long and asks again, at most three attempts
  in all, also for a video start (`startVideo`, which repeats no other
  answer). Do not add a retry loop of your own, and do not shorten the wait.
- Still busy after that: ask `aiBusyCode(failure)` (`src/lib/platform/llm.ts`,
  the CODE only, like `aiRefusalCode`) and show `common.aiBusy` ("One moment,
  please. Try again in a few seconds." German: "Einen Moment bitte. Versuchen
  Sie es in ein paar Sekunden noch einmal."). Never an error, never the
  door's own message.
- It is not a refusal: keep the person's input (rule R19) so that trying again
  is one click, and do not count it as an outage. A queued item is simply
  picked up again later.

### 4.3 A call nobody waits for

`complete({ ..., patience: "batch" })` tells the door that no person waits for
this answer (card #521). The door then waits out a provider's rate limit for up
to 110 seconds instead of failing after about 3. Only a background job sends it,
never a page, a button or a live check: they would hang for minutes. Because the
door already waited, `complete` then makes at most two attempts instead of
three. One call can take about four minutes, so the lease of a queue (rule R36)
has to be longer. A job with many calls needs its own stop for an outage: after
a few calls in a row without an answer (a refusal, section 4.1, is an answer),
ask without `patience` until one answers again (example: `crawl-patience.ts` in
EventLab and FundingLab).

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
  (kinds `fact`, `decision`, `event`, `task`, `text`; `question` is refused
  today, block 14) or `{ excluded: "<reason>" }`. The template's notes are raw material and say
  so. Write with `brain()?.remember(ctx, { sourceRef, kind, title, content,
  object })`: `sourceRef` is stable (`note:<id>`, `noteSourceRef`), `object`
  carries `visibility`, owner and collection as `containerOfThing`
  (`src/lib/access/container.ts`) reads them out of the record's list, and The
  Brain picks the brain of that level. A list these three cannot say (`CUSTOM`)
  is written for the owner only, never wider. Write from a job, not from the
  request: the client's `enqueueRemember` builds the payload for the Lab's own queue,
  `retryAdvice` says what to do with each error (402 park with a notice,
  429 back off, 401/404 mark the edge broken). Read with `recall`, which
  never throws (an empty list and a `failure` for a notice).
- **What may become knowledge** (rule R20). Only results the Lab itself
  produced from a person's work. Text from an untrusted visitor (a public
  form, a chat on a public page, an inbound mail) never becomes knowledge on
  its own; it is raw material. Writes go through the Lab's job queue, never
  as fire-and-forget calls from a request.
- **Recall never widens, narrowing follows** (rule R21). What a Lab shows
  from `recall` is limited to what the acting person may see in the Lab
  itself; a recall result never lets a person see more than the Lab's own
  access lists allow.
- **The Brain follows the list.** Every change of a list, an owner or the trash
  sets a mark in `brain_marks`, in the same transaction
  (`brainHooks(brainFollowers)` in the Lab-owned `src/lib/access/hooks.ts`; the
  Lab writes `brainFollowers`). The runner (`src/lib/access/brain-follow.ts`)
  forgets all addresses of the thing and then writes what `entriesOf` says, into
  the brain the list names (`src/lib/access/brain-target.ts`). It runs once after
  the commit, for at most 10 seconds, and every night (section 7a). The run after
  a click takes the things of that change first (all of one transaction), then
  older marks by number of tries and time; the night keeps that second order
  (`tests/db/brain-first.db.test.ts`). A Lab never
  names a brain and, with followers, never calls `remember` itself: when content
  changes, it calls `markForBrain` (`src/lib/access/brain-marks.ts`) in the
  transaction that saves it. A file with a delivery of its own exports
  `WRITES_TO_THE_BRAIN_ITSELF = "<reason, at least 60 characters>"`; block 14
  checks it. `brain_marks` is not in the tenant export. What lies inside a thing
  is marked with it by itself: the registry knows it. What a Lab MADE from a
  thing it does not know, so the follower of that thing names it in `alsoMark`,
  and `tests/unit/parity.test.ts` fails a Lab that writes something made from
  things while no follower does. Whether it is the right follower shows only on
  real rows: `madeFromGaps` (frame file `tests/support/made-from-check.ts`) asks
  the follower of every source, and the frame file
  `tests/unit/access-wiring.test.ts` fails a Lab that does not assert it in
  `tests/db` (`docs/ACCESS-LISTS.md`, "Things made from other things"). The same
  file asks every type on its own: one with a follower and without all five hooks
  is red, and so is one that a writing function names and nobody follows.
- **What a follower may say.** `entriesOf` answers entries without `object`,
  `target`, `readers` and `readersMode`: who reads comes from the access list
  alone, and the runner takes these words out of an entry built with a cast as
  well (`tests/db/forget-reason.db.test.ts`). `prefixesOf` names starts of
  addresses nobody can list any more, asked for the place of now (`null` =
  nowhere). A start has at least 3 characters, ends with `#`, `:` or `/` and
  holds the id of the thing as a whole part; anything else parks the mark with
  `BAD_PREFIX` before the first request (`tests/db/brain-prefix.db.test.ts`).
- **A circle that gets smaller** is no deletion: one forget without a reason,
  then the whole new circle. An address that is written no more is deleted and
  names its reason (`tests/db/brain-mark-reason.db.test.ts`).
- **Every deletion names why** (contract 1.5; block 14 rule 6; the words stand
  in `src/lib/brain-client/forget-reasons.ts` and nowhere else):

  | Word | When |
  | --- | --- |
  | `source_forbids` | the default: an objection, the lock or trash of a job, everything no person decided, a word the runner does not know |
  | `owner_deleted` | a person put the thing into the trash or erased it; said about the thing he clicked alone, never about what goes with it (inside it or made from it); names him, who is never kept in a mark; the hooks set it, a Lab does not. It gives way to every other word, so a circle that still waited to get smaller is not lost |
  | `customer_leaves` | the whole organisation is erased |
  | `leaver_private` | a person is erased, only for what is gone for certain, never for what stays |
  | `person_request` | a person asked for the deletion of his data; a Lab sets it with `markForBrain` |
  | `retention` | a deadline of the product ran out; never on a mark, and the new store erases nothing for it |

  (`tests/db/brain-mark-reason.db.test.ts`, `tests/unit/forget-reason.test.ts`).
  **`deleted` alone never means all gone.** A mark is done only when The Brain
  serves the knowledge of the address to nobody the Lab's rules exclude, so
  `released` alone (this person no longer reads it, others do) is not done. To
  `owner_deleted`, `NOT_ALLOWED_TO_DELETE` is an answer, neither done nor a
  failure: the mark stays, is never sent again, does not turn the night red, and
  `brainMarkStates` says `kept` with that code, so the page can tell the person.
  A `kept` without a warning, and `released`, stay open (`waiting`): after an
  hour or later the next try is made in the name of the thing's owner (after a
  hand-over: the successor), never as `source_forbids`, which would erase what
  only lies in the trash. If that try does not end it either, or the thing has no
  owner, the mark is parked and not sent again by itself: it counts as `parked`
  and `unsettled`, and the night is `marks_waiting`. The next change of the thing
  sets it due again. Once the row is gone for good, the address is ALWAYS asked for again as `source_forbids`, also
  after a clean first answer (what already lies in the trash of The Brain is not
  reported), and only that answer ends the mark
  (`tests/unit/brain-follow-answers.test.ts`).
- **A store that moves.** `STORE_MIGRATING` and `STORE_MODE_UNKNOWN`, as a
  warning or as a refusal, are waited for exactly like a reader who is not
  confirmed: nothing is parked or taken away, the same call goes out again after
  15 minutes, then hourly at the earliest (the runner starts once a night and
  after a click). The mark is parked after 168 tries, which counts tries and not
  days. A night that finds such a mark is not complete (`marks_waiting`). Unlike
  that answer they say nothing about the circle
  (`tests/unit/brain-follow-answers.test.ts`).
- **What an answer ends.** A reader who is not active (`READER_NOT_ACTIVE`) is
  done without him. A reader who is not confirmed (`READER_NOT_CONFIRMED`) leaves
  the mark "narrowed, readers pending": the same call goes out again, and after
  seven days the mark is parked and the night is red. A narrowing that was taken
  away and could not be written stays open as "taken away". A code the runner
  does not know is not done (`tests/db/brain-mark-reason.db.test.ts`).
- **No answer, no setting.** A forget or a write nobody answered may still
  arrive: the mark keeps its lease, up to 5 minutes, and the next run forgets
  first. While The Brain is not set up, nothing counts as forgotten for a type
  that writes or once wrote: its marks stay and a deletion answers "failed, ask
  again". Only a type that never wrote says so, with `neverWrote: "<reason>"`
  (never beside `entriesOf`, never for a type that wrote once). A move refuses it
  unless the migration map answers `brainToday: () => ({ kind: "none" })` for
  the type and has no `madeToday` for it
  (`tests/db/brain-not-forgotten.db.test.ts`, `tests/db/brain-marks.db.test.ts`).
  `npm run check:frame` names every type that uses the word in a note line, so a
  review sees who claims it (`neverWroteNotes`, `tests/unit/memory-door.test.ts`).
- **What a page may show.** `brainMarkStates(sql, organisationId, type, ids)`
  says `waiting`, `parked` or `kept` for ids the caller has already loaded for this
  person, and no other: it asks no right. A thing that is not in the answer has
  nothing waiting. That never means "it is stored"
  (`tests/db/brain-prefix.db.test.ts`).
- **The contract test of a Lab with The Brain.** Copy
  `tests/contract/brain-contract.test.ts`, name the Lab's own cases with
  `defineBrainContract` (frame files `tests/support/brain-contract.ts` and
  `fake-brain.ts`) and import it in a file under `tests/db`. Each case runs over
  the old and the new store. The two request files say what the Lab sends; they
  are written with `BRAIN_CONTRACT_WRITE=1`, never by hand, and the switch is
  refused in CI and on a tree that is not clean. A thing that stands under more
  than one address names the further ones in `otherRefs` of its case: a deletion
  and a smaller circle have to reach each, and a call to an address that is not
  named fails (`tests/unit/brain-contract-addresses.test.ts`).
- **Deleting an object forgets it.** The trash, a lock and the final delete set
  the same mark through the hooks of the registry. The tenant deletion erases the
  marks and forgets one prefix after the other (`MEMORY_REF_PREFIXES` and
  `<type>:` of every follower that may have written, after the commit and again
  on a repeated run, reported as a `brain` item); while a write from before it
  may still arrive, or The Brain is not set up for a type that may have written,
  it answers "failed, ask again" (`tests/db/brain-not-forgotten.db.test.ts`). The person
  deletion forgets the addresses of everything nobody else ever saw, of every
  type with a follower, BEFORE its transaction, so a failure leaves the database
  untouched and the next run still finds every id. In a Lab that writes, it also
  forgets what was made from those things, and answers "failed, ask again" as
  long as a mark of an erased thing of the organisation is still open. A
  refusal for an organisation that is no longer active is a `skipped` item:
  The Brain erases that tenant itself in the platform's deletion run.
  `tests/unit/platform-delete-coverage.test.ts` fails a service file that
  removes rows without a forget. Retention redaction does not forget: the
  results in The Brain outlive the raw material on purpose.
- **One allowance, for the person deletion only.** When nothing the Lab
  writes to The Brain holds a person (for example only the organisation's
  own settings decision), `platform-delete-member.ts` may skip the forget
  and say why in an exported
  `PERSON_DELETION_FORGETS_NOTHING = "<reason, at least 60 characters>"`.
  The day a function writes anything about a person, the constant goes and
  the person deletion forgets. The tenant deletion never has an allowance.
- **The edge is checked daily.** `brain-memory-recall` in
  `src/server/jobs/contract-edges.ts` asks the Lab's own staging server,
  `GET /api/platform/brain-status?organisationId=<uuid>` with the export key
  (section 6), because the staging Brain API is reachable over the private
  network only, never from the GitHub runner. The Lab
  (`src/lib/platform/brain-status.ts`) runs the host check above, then one
  `POST /api/memory/recall` with a real on-behalf token, and answers `200`
  with a state only: `ok`, `unconfigured`, `wrong-host` (no call) or `failed`
  (client code and HTTP status). Never a setting's value, never the items. A
  Lab that is not explicitly production never calls the production Brain. For a
  company on the new store The Brain answers `503` here until it has its W3
  step (contract 1.10): that reads as `failed` and is no wrong setting of the
  Lab. A page that shows how The Brain is doing shows the same.
- **Block 14 of `npm run check:frame`** (rule in
  `scripts/support/memory-door.mjs`, tested in
  `tests/unit/memory-door.test.ts`) fails a Lab without the module or the
  wrapper, a manifest entry without `memory` (or with an unknown kind or an
  exclusion without a reason), and, as soon as any function writes, a delete
  path without a forget (the person deletion passes with the allowance
  above). It finds `remember` and `share` of the client also where a file takes
  them off it or reaches them by a string. A `FUNCTIONS` built from spreads (`...CORE_FUNCTIONS`) is read
  through them: each spread must be a constant object literal declared in
  the manifest or imported by an `@/` or relative path, and a spread the
  check cannot read fails ("cannot read the spread ..."), never passes as
  zero entries. A Lab without things (`types: {}` in
  `src/lib/access/registry.ts`) has no type to hook. It exports the written
  reason `NO_TABLES` (at least 60 characters) next to the empty registry; then
  block 14 asks for no hooks. Forgetting on the deletion of an organisation and
  of a person stays a duty.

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
  identical across doors: the permission check (the access list, section 3),
  whose a new row is (`ownershipOfNew`), the write, and the audit line
  (`recordAudit`,
  `src/lib/audit.ts`). "No person behind it" (worker key, organisation or
  collection agent) is decided once, in `Actor.personUserId`.
- **Doors are thin adapters**: parse with the shared zod schema
  (`src/server/schemas/<object>.ts`), build the actor (`uiActor` in a server
  action or page, `openMachineDoor` in a route), call the service, map errors.
  A server action or route that writes an audit line or decides who
  sees a thing itself is a review finding.
- **One error mapping** (`src/lib/service-errors.ts`): a service throws
  `ServiceError(code, message)`; `withErrorEnvelope` turns it into the HTTP
  envelope, `actionErrorCode` into `?error=<code>` for the screen, and a tool
  sees `<code> (HTTP <status>): <message>` (`toolErrorFromHttp` over HTTP,
  `toToolResult` when it calls a service directly). Not found and "not yours"
  answer the same.
- **A new thing is private to the acting person.** Wider is always an explicit
  step afterwards, in the share dialog. What a credential without a person
  creates belongs to the managers of a place, and the list says who sees it;
  `ownershipOfNew` answers for every kind of caller, there is no second default
  in any door. `visibility` and `collectionId` are no input any more: answers
  still carry them, read out of the list (`private`, `collection`,
  `organisation`, `custom`), next to `access: { level }`; sent back unchanged
  they are accepted, any other value is `400 invalid_request`. They leave with
  the last step of the move.
- **Closed writes** (`assertWritesOpen`, `src/lib/access/maintenance.ts`): the
  first line of every function that writes. While an organisation moves to the
  lists it answers `503 maintenance`, before it looks at the thing. A door that
  calls no service with that line (a form of a visitor, a server action with its
  own write) asks `pausedCode` (`src/lib/access/action-guard.ts`) as soon as the
  organisation is known. A visitor gets `pausedResponse`
  (`src/lib/access/paused-response.ts`) or `PausedPage`
  (`src/components/access/paused-page.tsx`): back in a few minutes, 503, nothing
  about the thing. `tests/unit/pause-doors.test.ts` finds every action and route
  that does not ask. What the hooks of the registry ask after the commit counts
  for no door. It cannot tell whether the question comes before the write; that
  is proven by `tests/db/pause.db.test.ts` on real rows. The few exceptions stand in the Lab-owned
  `src/server/pause-open-doors.ts`. The same test holds
  `src/server/access/routes.ts` to its guard: each set of the shared handlers
  passes `guarded`, and each proof, the transactions, the platform client and the
  start of the deliverer (`onChanged`) their wrappers from `src/server/access/maintenance.ts`. Only two writes never ask, and
  no Lab adds a third (`PAUSE_EXCEPTIONS`, `tests/unit/pause-exceptions.test.ts`):
  the mirror row of the organisation and the last use of a key.
  **Mail links in the pause** (contract 24z.20 d): the door of a stop link and
  of a confirm link stays open as ONE line of `PAUSE_OPEN_DOORS`. Its reason
  says that it writes only rows the move does not compare, and the move document
  says that a restore replays them. No Lab closes half of such a door with a
  check the frame check cannot see.
- **Audit**: the line (action, object, details) is identical across
  doors. It never names the title of a thing that has an access list
  (`recordAudit` drops it): organisation admins read the protocol, also about
  things they may not see. Only the actor form differs, as the platform requires: the screen
  sends the person's Suite token, a key or token with a person sends
  `actorUserId` (the key's creator or the token's person, never anyone taken
  from the data), and a credential without a person sends `system: true` (the
  Suite shows "System"). A protocol line never throws and never blocks the
  write. Action names: `object.created|updated|deleted`; what happens to a
  list (`access.*`) is written by the shared package itself; otherwise `<LAB_KEY>.<what>`.
- **Who acts is passed, never guessed** (rule R22). A job carries the acting
  person (or `system`) explicitly from the moment it is queued; it never
  takes "the last editor" or the key's creator from the data.
- **A read never writes** (rule R23). A `GET` handler and a page render
  change no data. A server action calls `requireAccess` (`src/lib/rbac.ts`)
  before anything else.
- **Input never names the actor** (rule R24). `organisationId`, the acting
  user, `createdBy` and similar fields come from the actor, never from the
  body, the query or a header. Input schemas are strict (`.strict()`): an
  unknown field is refused, not ignored.
- **Bad input is the caller's error** (rule R25). Invalid input answers a 4xx
  with a code, never a 500; an ambiguous input (two matches, a date whose
  day and month order is a guess) is refused with a question, never guessed.
  A JSON body is read with `readJson(request)` (`src/lib/api-errors.ts`): a
  body above 1 MB answers `413 payload_too_large` before it is parsed; a
  route that needs more passes `{ maxBytes }`.
- **Long work is a job** (rule R26). A call that may take more than 25
  seconds runs as a job and the function returns its id; a status function
  (on all three doors) reports progress and the result. The proxy in front
  of the Lab cuts a request after about 100 seconds and an agent waits about
  30 seconds for a tool.
- **One-shot work happens once** (rule R27). A paid or outside action that
  must not repeat (a send, a publish, a charge) first claims its row with an
  idempotency key, then acts, then records the result. Two parallel calls
  give one effect.
- **States move along a declared table** (rule R28). Status changes follow
  one transition table in the service; nothing leaves a final state, and a
  no-op update changes nothing.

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

**The door code is the shared module `doors`** (beyondles-shared, card #383;
the version is the one `.beyondles-shared.json` declares), generated into
`src/lib/doors` and never edited here: the door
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
A frozen Beyondles key answers `401 key_frozen`. One that goes on, but not for
this Lab, answers `403 key_audience_ended`. The Lab remembers both for up to
60 seconds, also after the key was opened again. A key with more scopes than a
token can carry is `401 unauthorized` (`tests/unit/key-refusals.test.ts`).

- `POST /api/mcp` serves the tool catalogue (`src/lib/mcp/catalog.ts`) over
  Streamable HTTP; `mcp/server.mjs` is the stdio bridge for Claude Desktop/Code.
- **`openMachineDoor(request, "<functionId>")`** (`src/server/machine-door.ts`)
  is the first line of every `/api/v1` handler: credential (`requireApiKey`),
  release gate, rate limit, the function's scopes from the manifest (with
  its area scopes, section 5.4), the worker-only rule, and the `Actor`.
- **Two credentials, one entry** (`requireApiKey`, `src/lib/api-auth.ts`):
  - `x-api-key`: a Beyondles key (see above) or a key of this Lab. A Lab
    creates WORKER keys only (section 5.4, block 34); they see organisation
    rows only. Older USER keys, made before card #495, keep working and act
    as their creator without the admin roles (asked at the platform per
    request).
  - `Authorization: Bearer <on-behalf token>`: another Beyondles product
    (Beyondles HorAIzon, another Lab) calling for an organisation, a person
    or an agent. The platform signed it for audience = `LAB_KEY`; the Lab
    verifies it with the platform's public keys (`src/lib/platform/on-behalf.ts`,
    the re-export of the shared verifier, checked by the frame check). The view follows the agent:
    organisation agent = worker view, collection agent = its collection only
    (`source: "agent"`), private agent = its owner, no agent = the person
    (`sub`), neither = worker view. Every named person is checked at the
    platform (floor, membership, product access).
  - **No administrator behind a key** (owner, 29 December 2026, #453): a USER
    key, a Beyondles key, a program signed in through the Lab's OAuth door, a
    chat and an agent act as the person without the admin roles and without the
    groups in `ADMIN_LIKE_GROUPS`. Own things, shares, teams and being manager
    of a team stay. The shared package decides it once. A service reads roles
    from `actor.caller` or `actor.access`, which say the same, and never asks
    the platform for the role again. The refusal is the one an agent gets
    (`403 forbidden`). A session, a WORKER key and a plain token of another
    product do not change (`tests/unit/caller-principals.test.ts`).
  - Both together: `400 ambiguous_credential`. Without `ON_BEHALF_ISSUER` a
    token answers `503`; keys keep working.
  - A route reserved for WORKER keys also requires `via === "api-key"`: an
    organisation agent gets the worker view but never a worker-only route. A
    Beyondles key is never a worker key of a Lab, at no header: one without a
    person gets the view of a worker, and the door asks
    `beyondlesKeyId === null` on top (`403 worker_only`,
    `tests/db/beyondles-key-no-worker.db.test.ts`).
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
  A call for a person says its `origin`, so that a personal key stays a member
  there (docs/ACCESS-LISTS.md, "A call that is passed on").
  The payload both Labs exchange is one shared schema, and each side has a
  contract test against it (rule R29).
- **MCP answers keep their shape** (rule R30). An error names the failing
  field by its schema name; an empty result says so (`count: 0` and a hint
  what to try), never an empty text.
- The door code under `src/lib/doors/` is generated from beyondles-shared
  (`.beyondles-shared.json`, checked by `beyondles-shared/check`); change it
  there, never in a Lab. That shared check does not run in the public
  template or in a Lab outside the organisation, so `check:frame` always
  checks the copy itself:
  - **Block 5d** reads the version in `<dest>/.shared-version`, picks the
    digest set of `scripts/support/doors-pins.json` whose version range
    holds it, and compares the sha256 (LF-normalised) of every file; a
    missing, changed or extra file fails, and so does a version older than
    every set. The pin follows the Lab's own declared version: the newest set
    is open-ended, so a shared release that does not touch `doors` passes
    unchanged. A release that changes `doors` fails until the template ships
    the new set; take the template's `doors-pins.json`, never edit it.
  - **Block 5e** keeps the versions consistent: every declared module's
    `.shared-version` equals the `version` in `.beyondles-shared.json`, and
    every `beyondles-ai/beyondles-shared/check@v<x>` in
    `.github/workflows/*.yml` names that same version. While that version has
    no release tag, the digest set names the full commit it was made from
    (`commit` in `doors-pins.json`), and the workflow may name exactly that
    commit instead. Nothing else passes: no branch, no short hash, no other
    commit. Made again from the tag, the set names none and the tag is the
    only right answer.
- The core products (The Brain, Beyondles HorAIzon, Beyondles Suite) carry the
  same doors. `node scripts/check-frame.mjs --profile core --root <product>`
  checks one of them: its `doors.config.json` names the manifest, the parity
  test, the machine door, the MCP and OpenAPI routes, the exclusions doc and
  the doors copy (with `variant` for the CommonJS copy); block 5d holds that
  copy to the digest set of the product's declared version, in the flavour
  the product declares (`ts`, `ts+.js` or `cjs`), and block 3 requires
  `beyondles-shared/check@v<declared version>` (or the commit of block 5e). Block 4 fails a Lab-style provider key or an AI SDK; provider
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
  them. It still exists, because every function needs an area, but it is
  not published: `functionCatalogue()` builds through the template-owned
  filter `withPublishedAreasOnly(catalogueInput())`, which drops every area
  without a listed function (item 13). `catalogueInput()` itself stays
  unfiltered, so `manifestProblems` still checks every area. Block 32 fails
  a catalogue file that builds without the filter.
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
  `check:frame` block 32 reads the same rule from the files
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

- **Keys for programs come from the Suite** (card #495, owner decision of
  2026-12-01, block 34). A person who wants a key for their own program or
  agent creates a Beyondles key in the Suite (Settings, Access,
  `<suite>/settings/access`); the Lab has no screen, service, route, tool or
  script that creates a key of a personal kind (`USER`, `PERSON`). The Lab's
  settings keep the WORKER keys for its own scheduled jobs and integrations,
  titled "Worker keys", with one note and a link to the Suite's key page
  above them (built from `suiteBaseUrl(platformUrl())`, never a fixed host).
  `createApiKey` sets `kind: "WORKER"` itself and refuses any other kind.
  Every key the Lab issued before keeps verifying unchanged (`requireApiKey`,
  `normaliseKeyScopes`, the `bk_` exchange, on-behalf tokens); no row is
  deleted or altered. Older personal keys stay in the list, marked "Older
  personal key", so an admin can still revoke them. A Lab whose worker keys
  are made another way (seed, operator script) has no key screen at all.
- **New keys: read only.** The worker key form offers every scope as a tick
  box; the list shows each key's scopes. The Lab's own keys never carry area
  scopes (`normaliseKeyScopes` keeps the vocabulary only); area scopes come
  from a Beyondles key.
- **Who mints keys** (rule R58). Only a product admin of the organisation
  creates or revokes a worker key (`src/server/actions/api-keys.ts`); every
  key is bound to the one organisation it was created in, and a worker key
  owns nothing. A Lab never adds a second way to create keys (a tool, an API
  route, a job).
- **A company key goes with its maker** (contract 24z.22 b). The key stores who
  made it, from the session, never from the form; no door, answer or call log
  names him. It gives him no right. His departure freezes it, unless he is an
  administrator of the organisation; his return opens it again. The deletion of
  the person revokes every company key he made, also one of an administrator,
  before the maker is cleared. A scheduled job that uses such a key (for example
  `ops/cron/expire-notes.sh`) then needs a new one. `reassign-owner` revokes
  company keys too. Keys from before the maker was stored name nobody: the
  inventory of a departure counts them as `company_keys_without_maker`, the log
  code `ACCESS_KEYS_WITHOUT_MAKER` names them, and they go on until an admin
  replaces them (`src/server/access/keys-without-maker.ts`, frame file;
  `tests/db/company-key-maker.db.test.ts`). The names of the key table and its
  columns are the Lab's own, in `src/lib/access/company-keys.ts`; the registry
  takes `companyKeys` from there.
- **A Lab that keeps an `environment` on its keys** takes it from
  `labEnvironment()`, the question the doors ask, so that no key can be made
  that every door then refuses (contract 24z.19 b).
- **Keys from before scopes** carry `*` (full access, also to scopes added
  later), set by migration `0002_api_key_scopes`; the list marks them. An
  admin narrows an older worker key by creating a new worker key and revoking
  the old one. A program that still uses an older personal key gets a
  Beyondles key from the Suite (Settings, Access) instead, then the old key is
  revoked in the Lab.
- **On-behalf tokens**: `scopesFromClaims` is the one mapping. A classic
  token carries no scopes and gets the fallback rule (`onBehalfScopes`): a
  token that names a person gets every scope (the person is checked at the
  platform per request, and the calling product's agent safety asks a human
  before a `destructive` tool); a token without a person gets `read` and
  `write` only. A Beyondles key's token gets exactly its `scp` entries for
  this Lab, prefix stripped, never the fallback.
- **People in the screen** are not scoped: their limit is the access
  list, asked in the service, which every door shares.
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
default, `0` = off; all three lines are mandatory in `.env.example` and
passed by Compose, and `.env.example` never sets `0`, block 5 and 5b). The
limit keys on the verified credential (`key:<id>`, `cp:<product>:<org>`),
never on a client address alone. Over the limit: `429 rate_limited` with `Retry-After`
(JSON-RPC `-32029` on `/api/mcp`). A tool call also passes `/api/v1`, so keep
the v1 limit above the MCP limit.

**Per process.** The default store is in memory: each container and each
restart counts from zero. Right for one container per environment, which is
how Labs run. A Lab with several replicas calls `setRateLimitStore` once at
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

- **No secrets in an export** (rule R31): never a token, a secret or a key
  hash. A column that holds a token stores its hash only.
- **An export never stops silently** (rule R32). It has no hidden row limit;
  where it pages or caps, it counts and says so in the answer.
- **The organisation's things only.** The export holds what the whole
  organisation sees and what belongs to no person. What a person keeps private
  or shares with a team or with single people stays out. With `X-Exported-By: <userId>` (the admin who
  exports, counted only together with the key) it also holds what that person
  sees. When nobody can say who that is, the answer is
  `503 ACCESS_UNAVAILABLE` and never a shorter export.
- **No trace of what stays out.** A row of the access tables leaves only with
  its thing, and not when it names another thing that is not exported, of this
  Lab or of another product (`rowsOfExported`,
  `src/lib/access/export-rows.ts`). In every other exported row a single field
  that names something which stays out is emptied (`blankUnexported`, same
  file): the id of a thing or of a person who is not in the export, a list of
  such ids, and with the id every field that speaks of the same thing in other
  words, such as a calendar address or the text of an error. The template does
  it with the `noteId` of a section whose note stays out.
- **The export says what is missing.** `omitted` holds one number for a table
  and a reason (`personal`, `not-shared`, `outside-product`), never an id, a name
  or a number for one person. No field when nothing is missing (`omittedRows`,
  `src/lib/access/export-scope.ts`). Read the rows and their total in one
  `RepeatableRead` transaction. Rows of the access tables are not counted, and
  neither is a table in `LEFT_OUT_OF_THE_EXPORT`.
- **Personal rows without a list** (a chat, a score) leave only for the person
  who exports: `ownRowsOnly(rows, field, exporter === null ? undefined :
  options.exportedBy)`, where `exporter` is the answer of `callerOfPerson`. The
  header alone does not say that somebody is still a member. Company facts stay
  in.
- **Files follow their rows.** `EXPORT_FILES` (section 7c) gets the finished
  export and asks `scopeOfExported(exported).has(type, id)`: one set decides over
  rows and files. `entities` must be keyed by the table names of the registry,
  else the type is empty and its files stay out.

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
deletion log unchanged. In 6b a failed item may also carry `waitsFor`, the keys of
the products that did not say who else uses a thing of the person, or `waitsUntil`,
the last date of private things that wait for the nightly job. It is sent only while
every date lies ahead, so the platform raises no alarm for an ordinary wait.

`DELETION_PLAN` in `src/server/services/platform-delete.ts` is the one place
that decides, table by table: `delete`, `anonymise` or `retain` (the last two
with a written reason). `tests/unit/platform-delete-coverage.test.ts` enforces
it against the schema for EVERY model, child tables included; a table that
belongs to no organisation goes into `GLOBAL_TABLES` with a reason. Files and
other stores outside the database are removed in `eraseExternalStores` after
the commit and reported as items of their own.

**Erasure finishes at real size** (rule R33). Large tables are erased in
batches, every delete filters on an indexed organisation column, and a run
that stopped half-way completes when it is started again. A second run after
a complete one answers `ok: true` with zero counts.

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
is deleted when nobody else ever saw it (`firstSharedAt` empty, old column
`PRIVATE`) and handed to the successor otherwise; when nobody can prove that it
was private it lies in the trash for 30 days, and until then the answer is `ok: false`
with a `failed` item that says how many wait and until which day
(docs/ACCESS-LISTS.md, "When a person is erased"); the person leaves every
access list and circle through the shared `personDeletion`; a
`USER` API key they created is deleted, a `WORKER` key they made is revoked
and then loses its maker (section 5.4). `tests/unit/platform-delete-member-coverage.test.ts` parses the
schema and fails when a user-looking column (`userId`, `ownerId`, `email`,
`...ByUserId`, `...ById`) has no entry. Every statement carries the
organisation AND the user. Files that belong only to the person are erased
BEFORE the transaction; a failure there leaves the database untouched.

**By address (section 7c, item 2).** The platform may send an optional JSON
body `{ "email": "<address>" }`. The address is trimmed, lower-cased and
checked (`z.string().email().max(320)`); a body that is not a JSON object or
an invalid address answers `400 VALIDATION`, no body, an empty body or the
JSON value `null` (some callers send it) means deletion by user id only. With an address, `ADDRESS_PLAN` in the same file
lists the address columns of rows that carry no user id (`delete_rows` or
`anonymise`); each entry has an executor in `ADDRESS_EXECUTORS` that filters
by `organisationId` AND the address (case insensitive), inside the same
transaction. The address is never echoed or logged. The coverage test fails
an entry without executor, an executor without entry and an entry on a
column that is not an address column; an address column counts as decided
for the schema scan. The template stores no address, so the list is empty.
`tests/unit/platform-delete-member.test.ts`.

People who are not Suite users (guests, signers, visitors, leads) are the
customer's data subjects. Their erasure is the customer's request to us,
handled per Lab, and is not part of the profile deletion.

## 7. Operations

- **Where it runs.** Docker Compose on the Beyondles Labs host, one project
  per environment, ports on `127.0.0.1` only, images tagged `:latest`
  (production) and `:staging`. Public only through the tunnel.
- **Compose** (block 23). The services of all `docker/*.yml` files are read
  together (an override file such as `compose.staging.yml` needs no restart,
  health check or memory limit of its own). Every service without
  `profiles:` has `restart:`, `healthcheck:` and a memory limit
  (`mem_limit:` or `deploy.resources.limits.memory`); every `ports:` entry
  binds `127.0.0.1:`; no `privileged: true`, no `network_mode: host`, no
  `extends:`, no `docker.sock` volume, and no bind mount outside
  `/opt/<LAB_KEY>/`. The one-shot `toolchain` service (profile `tools`) is
  exempt from restart, healthcheck and memory by design.
- **CI** (`.github/workflows/ci.yml`, checked by block 3 and held to the
  template by block 18):
  - `Quality Gates · app`: type check, lint, unit tests, build and
    `npm run check:frame`, as plain steps, so it runs in any account.
  - `Migrations · postgres`: every migration on an empty Postgres, schema
    and migrations agree, the database tests (`npm run test:db`, config
    `tests/db/vitest.config.ts`). `npm test` never runs `tests/db`; in CI a
    missing `TEST_DATABASE_URL` fails the database tests instead of
    skipping them.
  - `Quality Gates · shared` (inside the Beyondles organisation only): the
    organisation's shared gates and `beyondles-shared/check`.
  - `PR title · card` (inside the Beyondles organisation only): the PR title
    names its card (`feat(#<n>): ...`).
  - Every job is a hard gate: no `continue-on-error: true` and no
    `if: false` in any workflow, and `pull_request` has no branch filter, so
    a PR stacked on another branch gets CI too. The required checks are
    `Quality Gates · app` and `Migrations · postgres`, set in the ruleset by
    Beyondles.
- **Deploys.** Staging deploys `develop`, production deploys `main`; on the
  host a watcher picks up each new commit (staging every two minutes). A
  merge to `main` is a production deploy. Deploy scripts live in
  `ops/deploy/` and are copied to the host, never edited there.
  `ops/deploy/staging-auto-deploy.sh` and `ops/deploy/production-deploy.sh`
  are frame files, byte for byte (block 18). The Lab's own part lives in
  ONE Lab-owned file, `ops/deploy/deploy.conf` (block 22):
  - `services=` lists the Compose services besides `app` that run the Lab's
    image (a worker, a jobs service for loops and scheduled jobs). Both
    scripts build them with `app`, start them with `up -d app <services>`
    after the migration and wait until each reports `healthy`; a service
    that is not healthy fails the deploy with the same exit and alert as
    the app. A listed name that is no service of the compose files fails
    the deploy before the build. Block 22 fails a name that is not in
    `docker/docker-compose.yml`, `app`, `postgres` or a `profiles:`
    service, and every service of `docker/docker-compose.yml` that builds
    from the repo (any `build:`, also a second Dockerfile) or runs the
    app's image but is not listed (it
    would keep OLD code running against the migrated database, or never
    start). Reason: a Lab moved its loops into a jobs service, the deploy
    started only `app`, and requests stopped expiring.
  - `mail=yes` (default) or `mail=no`. With `yes` the production deploy
    stops before build and migration, with one line that names the
    settings only, when `PLATFORM_MAIL_ENABLED` is off, `log` or an unknown value (unset counts as on) or the
    platform address or key is missing in the `.env`, and fails after the
    swap when `/api/health` does not report `mail: on`. One exception, set
    on the server and never in the repository: with an explicit off or
    `log` AND `PLATFORM_MAIL_OFF_ON_PURPOSE=yes` in the same `.env` the
    server holds mail back on purpose; the deploy writes `OFF ON PURPOSE`
    into its log, goes on, and fails after the swap unless `/api/health`
    reports `mail: off`. Use `log` there, so every send is skipped and the
    Lab keeps its rows due instead of failing them, provided every caller
    checks `mode === "skipped"` (section 7c, "A skipped mail is not a sent
    mail"). `mail=no` declares
    that the Lab sends no mail at all; block 22 then fails any call of
    `sendMail` or `sendCustomerMail` outside `src/lib/platform/`.
  - `require=NAME_ONE,NAME_TWO` (optional): settings in the host's `.env`
    the Lab cannot run without. The production deploy stops before the dump
    and the migration when one is missing or empty, with a line that names
    the setting, never its value; the staging deploy only logs a missing one
    and goes on. Block 22 fails a name that is not upper-case letters,
    digits and underscores, a name listed twice, and a name that appears
    nowhere in the Lab's code (`src/`, `scripts/`, `docker/`, `prisma/`) or
    `.env.example`. Reason: a Lab went live without a key it needs, and
    only its health answer said so.
- **Deploy and shell scripts** (block 22): a lock waits with a timeout and
  logs when it gives up, never `flock -n` (a skip leaves a merge
  undeployed, logged or not); a database dump only through the host's encrypted
  `pre-deploy-dump.sh`, and every production deploy that migrates dumps
  first; never a seed (`db:seed`, `prisma db seed`, `npm run seed`) in
  `ops/` or the Dockerfile; never `docker restart` (it does not reload the
  environment; recreate the container); never `git clean` (it deletes the
  untracked `.env`).
- **Migrations of the template.** A Lab gives a migration of the template its
  own next number or date and keeps the words after it, for example
  `0018_brain_mark_reason`. A migration that has run anywhere is never renamed
  and never changed. `brain_mark_reason` always comes after the migration that
  makes `brain_marks`. `organisation_id_lower` stops at an organisation stored in
  capitals: count before the release (`docs/ACCESS-LISTS.md`, "One spelling of the
  organisation").
- **Migrations** (block 24): one folder per migration under
  `prisma/migrations/`, named `<number>_<lower_case_name>`, and the leading
  number is unique. Two folders with the same number apply in an order
  nobody chose. **The one, closed exception** (owner decision of
  2026-12-01): duplicates that are already applied on a database stay,
  because renaming an applied migration makes Prisma run it again. The Lab
  lists their exact folder names in `prisma/migration-baseline.json`
  (`{ "appliedDuplicates": ["<folder>", ...] }`, nothing else). A number
  passes only when every folder that carries it is listed; the list may hold
  only folders that exist and share their number with another folder; a new
  folder with a listed number, or any new duplicate, still fails. The file
  is written once for the duplicates a Lab already has and never grows with
  a new migration: in a pull request (`GITHUB_BASE_REF`, or `--base
  <branch>` locally) every listed folder must already exist on the base
  branch, because only a merged migration can have been applied; CI fetches
  the base branch for this. A release pull request (head `develop`, base
  `main`) is checked against `develop` instead: its listed folders were
  checked when they entered develop and are applied on staging, while main
  gets them only with this release (CI fetches develop for it). It is the
  only exception of its kind: there is no general waiver list.
- **Runtime pins** (block 19): `package.json` declares `engines.node` and
  `engines.npm`, and every `FROM node:<v>` in `docker/Dockerfile` and every
  `node-version:` in the workflows has the same Node major.
- **Repo and image hygiene** (block 21): `.dockerignore` keeps `.env`,
  `.env.*`, `*.dump`, `*.dump.age`, `*.sql.gz`, `backups` and `seed-backup*`
  out of the image; `.gitattributes` sets `eol=lf`; every tracked path
  segment is a plain name or a Next.js route form; no tracked empty file
  except `.gitkeep`.
- `GET /api/health` answers without a database and reports the door state.
- Two languages (`messages/de.json`, `messages/en.json`), same keys, checked. The language comes from the Suite setting via the
  `NEXT_LOCALE` cookie, default English; no language switcher in the Lab.
  German uses the formal "Sie", never "du" or the informal plural "ihr" (checked, section 3a).
- **Own icons** (icon block). A real Lab ships its own icon: the Beyondles
  tile with the Lab's toolbox glyph in `design/app-icon.svg`, rendered by
  `scripts/render-icons.mjs` into `src/app/icon.png`, `src/app/apple-icon.png`,
  `src/app/favicon.ico` and `public/icon-maskable.png`; none of the four may
  still be the template's. The middleware lists every icon path (also
  `/favicon.ico`) as public, so a phone gets the icon and not the login, and
  `docker/Dockerfile` copies `public/` into the runtime image.
- "Back to Suite" in the topbar of the shared frame (section 3a).
- **TypeScript entries outside Next (block 36).** Every place the Lab
  starts TypeScript through tsx names the scripts tsconfig:
  `tsx --tsconfig scripts/tsconfig.json <file>`. This holds for package.json
  scripts, shell scripts under `scripts/` and `ops/`, Compose commands,
  Dockerfiles (`CMD`, `ENTRYPOINT`, `RUN`) and CI steps. Why: the frame's
  platform clients import the `server-only` marker, which only Next resolves;
  `scripts/tsconfig.json` maps it to `scripts/support/server-only.ts`. A plain
  `tsx <file>` crashes at start with "Cannot find module 'server-only'". Unit
  tests run under vitest with their own alias and never see it; a worker
  container crash-looped on staging for exactly this reason. Every
  long-running or scheduled tsx entry (the jobs runner `scripts/run-job.ts`,
  a Lab's worker or scheduler, any tsx entry a Compose service starts) has a
  load test: `expectEntryLoads({ file, command })` from
  `tests/support/tsx-entry-load.ts` starts it with the image's command and
  `TSX_ENTRY_LOAD_CHECK=1`; the entry checks that variable after its imports,
  prints `tsx-entry-loaded <file>` and exits 0 (docs/BUILDING.md, 2a).
- **A worker outside Next** starts with
  `tsx --tsconfig scripts/tsconfig.json <entry>` and runs every job through
  `runJob`; a job called past it writes no heartbeat and reports to nobody.
  `tests/fixtures/tsx-entry/worker-entry.ts` is the pattern for the access
  jobs (`tests/unit/worker-entry.test.ts`).

## 7a. Lab learnings built in (since September 2026)

Each rule below cost a real incident in an earlier Lab. The template makes
it true by construction; `npm run check:frame` and the unit tests keep it so.

- **Every job ends with one line and an exit code.** Jobs run through
  `src/server/jobs/run-job.ts`: one line
  `job=<name> status=complete|incomplete counts=…` (counts, never ids), exit
  1 when incomplete. Run one with `npm run job -- <name>`; on the server from
  the host's cron:
  `docker compose ... run --rm --no-deps toolchain npm run job -- retention`.
  A job that did only part of its work returns `complete: false` with a short
  `reason` instead of throwing. One that had something due and did none of it
  says so: `{ counts: { due, done }, complete: false, reason:
  "due_but_silent" }`.
  check-frame (block 9) fails on an empty `catch {}` (also spread over
  several lines or holding only a comment), `.catch(() => {})` and `|| true`
  in `src/`, `scripts/`, `ops/`, `mcp/`, `docker/` (generated shared copies
  excepted).
- **An empty value is not a value** (rule R34). A setting that is empty
  counts as missing; numbers are parsed with a fallback for the empty string
  (`Number("")` is `0`, not "unset"). A switch is read as exactly
  `=== "true"`; the dry run of deleting jobs is the deliberate inverse (only
  an explicit "off" is real, see below).
- **Security is never a switch** (rule R35). Encryption, guards and checks
  have no setting that turns them off. A transitional switch (a migration
  window, a fallback) has an end date in `docs/OFFEN.md`.
- **Queues survive bad rows** (rule R36). A queue claims work with a lease,
  counts attempts up to a maximum, and parks a row that keeps failing
  instead of retrying it forever or blocking the rows behind it.
- **Jobs at real size** (rule R37). Imports stream instead of reading a
  whole file; every `findMany` in a job has a `take` and pages; a job is
  tested with data of the size a real customer has.
- **No customer content in logs** (rule R38): counts, ids and codes only,
  never a text, a name, an address or a body.
- **Syncs delete too** (rule R39). A job that mirrors an outside source
  creates, updates AND deletes, with the deletion guards below; it never
  truncates and never cuts a long text silently.
- **Limits are sized** (rule R40). A Lab that sets a limit (a rate limit, a
  `*_MAX_SHARE`) writes in its `.env.example` comment the worst real day it
  is sized for. The template's defaults are starting points, not
  measurements, and its comments say so.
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
- **Three nightly jobs for the access lists.** `access-reconcile` computes again
  who sees each thing and repairs a difference (not while an organisation moves,
  until its writes are open again; in the pause it is complete and says
  `waiting`, which raises no alert); `access-purge` erases what lay
  in the trash or was locked for 30 days, and first asks who else uses a thing
  of somebody who left and hands what others need to the successor, else to the
  admins of the Lab. It fails with `overdue` when something is due for three days
  and still there, and with `failed` when the night of an organisation broke off;
  a product with a nightly job of its own around `purgeDue` has to end as failed
  the same way when the answer says `overdue`, because the package only counts;
  `brain-follow` works off the marks for
  The Brain that a click could not finish, and fails with `marks_parked`,
  `marks_failed` or `marks_waiting`. The host's cron runs all three through
  `ops/cron/access-nightly.sh`, one after the other; a failed one never
  keeps the next from running. A Lab with a worker calls
  `registerAccessJobs(queue)` (`src/server/jobs/access-jobs.ts`) at its start,
  one with a loop of its own uses `dueAccessJobs(since, now)` with `runJob`, and
  both then drop `ops/cron/access-nightly.sh`. One way, never two:
  `tests/unit/access-jobs.test.ts` checks it. The deliverer of the access events
  is not on that list: it runs all day in the web process. The list and the three
  jobs are frame files; they take tables and columns from the registry.
- **Deletion guards.** `src/server/jobs/deletion-guard.ts`: empty input
  stops, more than 10 % of a table in one run stops (`*_MAX_SHARE`; for
  retention, 10 % of the rows not yet redacted), and a
  dry run is the default: only an explicit `false`/`0`/`no`/`off` is real,
  `true`/`1`/`yes`, a typo or an empty value are dry.
- **Retention.** `src/server/retention/registry.ts` lists every tenant table
  with personal data (columns, period setting, default) or says why a table
  has none (a test compares it with the export's tenant tables). A table left out
  of the export stands in `WORK_LISTS` there, with its end. The nightly
  `retention` job redacts with the guards above. A redacted row cannot be
  written back: the database trigger of migration 0003 refuses it, the
  service answers `conflict` first (`redaction.ts`), and `tests/db` proves it
  on a real Postgres. `npm run docs:retention` writes the privacy-note lines
  to `docs/RETENTION.md`.
- **Migrations run in CI.** Job `Migrations · postgres` applies every
  migration to an empty Postgres, checks schema and migrations agree, and
  runs `tests/db` (`npm run test:db`) and the leak suite
  (`npm run test:leak`: every function against every kind of caller, in a
  database of its own whose name contains `_h1`). Make it a required check next to `Quality Gates · app`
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
  `## Not tested` section is mandatory; before a release
  (`npm run check:frame -- --release`) it must hold at least one real line
  and differ from the template's text (block 10). No doc names a retired
  host, and "not built" or "backlog" is never a reason in
  `docs/EXCLUSIONS.md` (block 10).
- **No provider keys, one key per purpose, pinned images.** check-frame fails
  on provider key names and on `PLATFORM_LLM_*` outside `src/lib/platform/`;
  AI calls carry `{ useCase, level }` or `{ model, fallback }`, never a key.
  Each key has one job: `PLATFORM_API_KEY` (calls to the platform),
  `PLATFORM_EXPORT_KEY` (platform reads the export), `PLATFORM_DELETE_KEY`
  (platform deletes), `PLATFORM_REASSIGN_KEY` (platform hands a leaver's
  objects over and revokes the leaver's keys; the third part of the Lab's
  `EXPORT_SOURCES` entry, `name=baseUrl|exportKey|reassignKey`), worker API
  keys (schedulers). `.env.example` carries every one of them and the other
  platform lines (`BRAIN_API_URL`, `ON_BEHALF_ISSUER`, `MCP_SELF_BASE_URL`,
  the three rate limits; block 5); Compose passes the reassign key and the
  rate limits; the reassign check reads only `PLATFORM_REASSIGN_KEY`, the
  delete check never reads the reassign key, the export check reads neither
  (block 5b). Third-party images in
  Compose, CI and the Dockerfile are pinned by digest; check-frame fails on
  an unpinned one (block 12).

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
  own recipients). Block 30 fails any Beyondles address in Lab code (the
  support link comes from `SUPPORT_MAILTO` in `src/lib/suite-url.ts`) or a
  read of `OPS_ALERT_EMAIL` anywhere outside `src/lib/platform/ops.ts`, and any own
  push channel (`web-push`, an `ntfy` host): notifications to people go
  through the platform's one notify door.
- **Retry before alarm, and clear it** (rule R41). A transient failure is
  retried before it raises an alarm, and every alarm gets an all-clear on
  the next success (`--resolve` for the server client, the next `ok` report
  for `reportOps`).
- **Customer mail has a send window** (rule R42). A job that mails
  customers declares the hours it may send in the customer's time zone, and
  never sends at night because a run was late.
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
  `--level` it files level 1, so a staging failure would page as a
  production emergency. A staging script passes
  `--environment staging --level 3`. `npm run check:frame` (block 17,
  `scripts/support/alert-calls.mjs`) fails on every call that lacks one. A
  script that reports through the Lab's own job frame (`runJob`,
  `reportOps`) never calls the client and is not affected.
- **Remedy.** Every check a Lab adds needs a remedy entry at Beyondles (the
  ops repository): an automatic repair operation or a person with the
  reason. A job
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

## 7c. Extension points (Dev #496)

Every Lab need that the frame used to force into a per-Lab special path has
ONE fixed, named place here, used the same way by every Lab and controlled by
`npm run check:frame`. Where a security rule is stricter, the stricter rule
wins and the case is listed in section 8.

**Which call a departure makes.** While `products.access_model` of the Lab at
the platform is `legacy`, a departure calls `POST /api/platform/reassign-owner`.
From `lists` on the platform never sends that call, with or without a case: it
would hand over the private things too. It then asks
`/api/platform/offboarding/*` (`inventory`, `execute`, `reinstate`), and the
Lab erases by itself what was locked 30 days before.
`execute` before a whole `inventory` answers `409 INVENTORY_REQUIRED` and does
nothing; the platform then asks for the inventory again. Both ways use
`PLATFORM_REASSIGN_KEY`. Without it a Lab on lists is not asked, and every
departure stays open with `no_reassign_key`, so the key is set before the
switch.

**Hand-over with the same person.** `POST /api/platform/reassign-owner` with
`fromUserId` equal to `toUserId` (any case) answers `200` with
`{ reassigned: UNCHANGED_REASSIGNED, revokedApiKeys: 0, unchanged: true }`
after the key and uuid checks, without calling the service, so a retry is
idempotent and moves nothing. `UNCHANGED_REASSIGNED` is exported by the
Lab-owned `src/server/services/platform-reassign.ts`: the same names the real
`reassigned` carries (also counts such as `deleted` or `cancelled`), every
value the literal `0`, so a caller reads the same fields either way (check
35r fails any other value). A Lab service may return `details` (flat integers only, e.g. how many
of each thing moved); the route copies it to `data.details` and drops it when
any value is not an integer. Frame file (block 18),
`tests/unit/platform-reassign.test.ts`.

**Hint in errors.** `new ServiceError(code, message, fields, hint)`: the hint
says what the caller can do next. Only the Lab's own service sets it, never
from caller input; it is capped at 300 characters with control characters
removed, sent as `error.hint` over HTTP and as ` Hint: <hint>` in the tool
text (`toolErrorFromHttp` reads it from the envelope).
`tests/unit/service-errors.test.ts`.

**Neutral not found.** `not_found` always answers `Not found.` on every door,
whatever the service wrote, so no answer hints that a foreign id exists.

**Sender name without own mailbox.** `customerMailFrom` returns `{ name }`
alone when the unit has no verified address; the mail door then sends from
its own address with that display name. Line breaks, quotes and angle
brackets are removed, the name is capped at 100 characters. A noreply
literal still fails block 30. `tests/unit/customer-mail.test.ts`.

**Anonymised AI requests.** `complete({ ..., anonymised: true })` forwards the
flag to the AI door. Set it only on text that came back from the platform's
anonymise door; the door decides what follows from it. Direct calls stay
refused (block 27).

**Reporting desk never throws.** `reportOps` resolves to `false` on every
failure, including a failing log sink, a mail module that does not load
(`code=MAIL_FAILED`) and an answer whose body cannot be read.

**Sign-in return address keeps the query string.** Without a cookie the
middleware sends `callbackUrl = NEXT_PUBLIC_APP_URL + path + query`; with an
expired token `rbac.loginUrl` does the same from `x-lab-pathname`. Over 2048
characters the return address is the home page `/`. The base is never the
request's Host, and a path that is not local (`//host`, `/\host`) still gets
the plain Suite login. `tests/unit/middleware.test.ts`,
`tests/unit/rbac-access.test.ts`.

**MCP kill switch.** `MCP_ENABLED=false` (any case) closes `/api/mcp` and
`/api/mcp/describe` with `503 mcp_disabled` before any credential check;
empty or any other value keeps them open. REST and screens are unchanged.
The variable is in `.env.example` and the compose file (block 5b).
`tests/unit/mcp-door.test.ts`.

**Call log names only the token's sub.** The tool-door log line's `sub` is
the on-behalf token's own `sub` (`callLogSub` in `src/lib/api-auth.ts`); a
key's creator or a private agent's owner is never logged as the caller, and
without a token `sub` the line says `-`.

**Lab key as Bearer (check 35a).** `readCredential()` in
`src/lib/credential.ts` is the one reader of the caller's credential. A
`Authorization: Bearer` value that starts with this Lab's `API_KEY_PREFIX` is
a Lab key, exactly like `x-api-key`; both headers with different values
answer `400 ambiguous_credential`. A Bearer whose JWS header names an
on-behalf type goes to the on-behalf path; one that carries the property of a
registered verifier goes to that verifier (check 35h, below); any other
Bearer counts as no credential. So no token ever goes to two verifiers. A key
value without this Lab's `API_KEY_PREFIX` (and not a Beyondles key) answers
`401 unauthorized` before any database lookup, like an unknown key. The MCP self-call forwards such a key in `x-api-key`. Block 35, check
35a, fails any other file in `src/` that reads the `Authorization` header:
`.get("authorization")`, the name kept in a variable or used as an index,
and every way to read all headers at once (`Object.fromEntries(headers)`,
`headers.entries()`, `forEach`, `keys`, `values`, spread). An outbound header
object that names the header (`{ header: "authorization", ... }`) passes.
`tests/unit/credential.test.ts`, `tests/unit/lab-extensions.test.ts`.

**Lab-owned public paths (check 35c).** The middleware lets through the
frame's paths (`FRAME_PUBLIC_PATHS` in `src/lib/public-paths-rules.ts`) and the
Lab's own list `LAB_PUBLIC_PATHS` in the Lab-owned `src/lib/public-paths.ts`,
both by whole path segments (`/share` opens `/share/x`, never `/sharex`). The
middleware never was the security boundary: a listed route guards itself and
answers 401 or 404, never a redirect to the Suite login. Check 35c fails an
import in the list, a path that does not start with `/`, `/` itself, `/api`,
a wildcard or pattern, a path at, below or above a frame path (`/api/v1`,
`/api/mcp`, `/api/platform`, `/api/health`, `/_next`, ...), and an entry
without a reason. A static file keeps one extension in its last segment
(`/embed.js` for an embed script on customers' sites; any other dot fails).
Two optional keys, both fixed: `methods: ["POST"]` opens the path for a
cookie-less POST only, a GET still goes to the Suite login (a share target
that keeps the shared post across the sign-in); `rewriteTo: "/api/public/<route>"`
(only together with `methods: ["POST"]`) hands that POST to a dedicated Lab
route below `/api/public/` with the rest of the path, so an RFC 8058
one-click unsubscribe POST to the page address `/unsubscribe/<token>` reaches
`/api/public/unsubscribe/<token>`. Check 35c fails any other method, a
`rewriteTo` without POST, a target that is not a literal route below
`/api/public/`, and a target equal to the entry's own path. The middleware
checks the target again at run time and does not rewrite a request whose
rest holds `//` or a dot segment. Check 35c also fails a frame page
(`/settings`), a segment that starts with a dot (`/.env`) and an empty
segment (`//`). A Lab's own API path below `/api/` that is not frame ground
(a webhook, `/api/public/...`) stays allowed as a plain entry. A
Embed pages: an entry with `embed: true` (a plain GET page, never with
`methods` or `rewriteTo`, never under `/api`; check 35c) is a page the Lab's
customers frame in their own websites. The middleware asks the frame route
`GET /api/embed-policy?path=<page>` inside the container (`selfBaseUrl()`),
which answers only for such an entry and calls the Lab-owned
`embedPolicyFor(pathname)` in `src/lib/embed-policy.ts` (the object's stored
origins and its own language, or null for an unknown object). The frame
validates every origin (`src/lib/embed-framing.ts`: `https://host[:port]` or
`http://`, lower case, no path, no wildcard, no keyword, at most 50) and sends
`Content-Security-Policy: frame-ancestors <origins>`, or `'self'` when none is
left, the object is unknown or the lookup failed. Answers are kept 5 minutes
per path (30 s without origins, failures not at all). A language from the
policy (`de`, `en`) reaches the page as the request header `x-lab-locale`,
read first by `src/i18n/locale.ts`; the middleware removes a client-sent one
everywhere. No other page gets a framing header from the frame.
`tests/unit/embed-framing.test.ts`. A
dynamic segment needs no pattern: `/unsubscribe` already opens every
`/unsubscribe/<token>`. The bare `/api/platform-notifications` is not public
(only the paths below it are; there is no route at the bare path).
`tests/unit/public-paths.test.ts`, `tests/unit/middleware.test.ts`,
`tests/unit/lab-extensions.test.ts`.

**Tenant export with files (check 35b).** A Lab that stores files sets
`EXPORT_FILES` in the Lab-owned `src/server/services/platform-export-files.ts`
to an async generator of `{ organisationId, path, read }` for ONE organisation (default
`null`). It is called with the organisation's id in lower case and the exported rows, and yields a
file only when its row is among them (section 6), asked with
`scopeOfExported`. Then `/api/platform/export` answers with a streamed ZIP unless the
caller asks for JSON only (`application/json` named and no `application/zip`,
`application/*` or `*/*` with a quality above 0); without `EXPORT_FILES` the
answer is always JSON. The platform's collector sends
`Accept: application/json, application/zip`, tells the answers apart by
`Content-Type` and compares `X-Organisation-Id`, which the ZIP carries; it
stores the ZIP as it is. The ZIP (stored, ZIP64, one chunk
in memory, `src/lib/zip-stream.ts`): `export.json` first (the same envelope as
the JSON answer), the files under `files/`, `incomplete.json` last with
`{ incomplete: [paths] }` for unsafe paths (traversal, absolute, control
characters) and failed reads. A cut-off file never looks valid: a file up
to 16 MiB is read completely before its entry starts, so a read that fails
half way leaves no entry and only a line in `incomplete.json`; a larger file
is streamed, and a failure in it aborts the whole answer (`zipStream` errors
the stream), so the collector sees a failed download instead of an archive
with a truncated file. One spool at a time keeps memory bounded. A JSON-only
answer of a Lab with `EXPORT_FILES` carries `files: { included: false,
reason }`, and `exportOrganisation(organisationId, { filesInArchive })`
tells the Lab's export whether its rows may point at `files/<path>`: with
`false` a row says the file is not included, never a path to nothing.
`tests/unit/platform-export-zip.test.ts`
covers no header, the platform's header, `*/*`, JSON only and a Lab without
files. Key and organisation checks come first, as before. Check 35b
fails a missing `EXPORT_FILES` export, a non-null value without a query,
any Prisma read (`findMany`, `findFirst`, `findUnique`, `groupBy`,
`aggregate`) whose own `where` does not name `organisationId` plainly
(shorthand or `organisationId: organisationId`), `not`, `NOT`, `OR` or raw
SQL in the file, and direct `fs` or `fetch` (read through the Lab's storage
service). A text rule cannot prove a filter, so the route also drops every
yielded file whose `organisationId` differs from the requested one, without
naming it in `incomplete.json`. `tests/unit/zip-stream.test.ts`,
`tests/unit/platform-export-zip.test.ts`, `tests/unit/lab-extensions.test.ts`.

**Lab-owned health fields (check 35d).** `labHealthFields()` in the
Lab-owned `src/lib/health-extra.ts` returns scalars that `/api/health`
spreads first, so frame fields (`status`, `service`, `access`, `onBehalf`,
`brain`, `mail`) always win; a value is a string, number, boolean or null, or one
level deep a plain object or an array of such scalars (`workers: { mail:
"ok" }`, `queues: ["mail"]`); anything deeper is dropped, and a throwing function answers `labFields: "error"`, never a
500. The answer is public, so the function returns state words only: check
35d fails async code, `fetch`, an import of the database, Prisma, a door or
a generated client, and any use of a setting other than as a test
(`Boolean(process.env.X)`, `process.env.X ? "ok" : "unconfigured"`,
`===`/`!==`). It also fails `process.env` used any other way than
`process.env.NAME` or `process.env[...]` (destructured or given a short name),
since that would hide every later use. `tests/unit/health-extra.test.ts`,
`tests/unit/lab-extensions.test.ts`.

**Legacy tool names (check 35e).** A tool in `src/lib/mcp/catalog.ts` may
carry `aliases: ["old_name"]` so an older agent keeps working after a
rename. `tools/list` shows each alias as its own entry titled
"<title> (old name)" with the same schema and annotations; `tools/call`
runs the canonical tool with its scopes and area, and the call log names
the canonical tool. Check 35e fails an alias that is not a plain string
literal of lowercase letters, digits and `_`, a duplicate, another tool's
name with or without the Lab prefix (`<labkey>_<name>`), and any own scope or
area. An OLD tool that an agent still calls with its OWN argument shape
(not a plain alias) stays its own catalogue entry with `legacyOf: "<tool>"`,
the name of the tool it stands for: it belongs to that tool's manifest entry
(same function, area, scopes and route), so `GET /api/mcp/describe` shows it
available exactly when that tool is, and the tool's extra right applies to it.
It is never a manifest entry of its own and the parity test leaves it to
`legacyToolProblems` (`src/lib/mcp/legacy-tools.ts`, run on every Lab by
`tests/unit/parity.test.ts`): the target exists in the catalogue and the
manifest and is no legacy entry itself, the scopes equal the function's, the
access is not weaker, the call goes to the function's route, no aliases.
Check 35e fails a `legacyOf` that is not one literal tool name of the
catalogue. `tests/unit/legacy-tools.test.ts`. `tools/list` never lists an alias that equals a real tool name, so a
read tool's annotations can never be shown for a destructive tool. The
catalogue entry is the one place for an alias: `GET /api/mcp/describe` lists
each alias the same way ("(old name)", German "(alter Name)") with the
availability of its tool, area included; the manifest's `mcp` door names only
the tool (the shared type refuses `aliases` there). `tests/unit/mcp-server.test.ts`,
`tests/unit/lab-extensions.test.ts`, `tests/unit/describe-aliases.test.ts`.

A Lab with an OAuth door of its own takes `oauth-door` as one more module:
a line in `.beyondles-shared.json` with `dest` `src/lib/oauth-door`, then a
sync. The template does not carry it.

**Registered bearer verifiers (check 35h).** A Lab whose customers' programs
already sent a token that is not a Lab key (an MCP client signed in through
the Lab's own OAuth door, a Suite token forwarded by another Beyondles
product) registers it in the Lab-owned `src/lib/bearer-verifiers.ts`. Only
two verifiers exist, both built by the frame (`src/lib/bearer-door.ts`):
`oauthDoorVerifier({ name, door, doors, scopes })` for the door made with
`createOAuthDoor` of the shared module `oauth-door` (chosen by the door's
`<access>_` / `<refresh>_` + 64 hex form, verified by the door's own
`verifyBearer`: hash lookup in this Lab's store, ACCESS kind, not revoked, not
expired; a token of another Lab's door is unknown here), and
`suiteSessionVerifier({ name, doors, scopes })` (chosen by the unverified
`iss` `company-brain`, `aud` `brain-app`, `type` `access`, verified with
exactly the cookie check, `verifySuiteToken` in `src/lib/auth.ts`). A token
goes to the one verifier whose property it carries, never to a second one;
one verifier per kind. A verified token is a person in an organisation and
then runs every check of a USER key: the door list (`v1`, `mcp`; `mcp` needs
`v1`, unlisted door = 401), release gate, rate limit, the person's access at
the platform (no access 403, gone or withdrawn 401), the organisation mirror on
writes, and every function's own scope check against the registered `scopes`
(never `*`). `via` is `bearer`, `bearer` names verifier, token id and client;
the tool-door call log writes it as `api-key`. Register only what the Lab
accepted before. Check 35h fails anything but the two factory calls in the
list, any key besides `name`, `door`, `doors`, `scopes`, a missing literal
scope list, `*`, inline code (function, arrow, class, `fetch`, a setting,
`matches:`, `verify:`, spread), a `door` that is not imported from a Lab module
built with `createOAuthDoor` from `@/lib/oauth-door`, and any other Lab file
that uses the factories. A request without any credential to a door that a
registered OAuth door serves (`doors`) answers `401` with the door's own
`WWW-Authenticate: Bearer resource_metadata="..."` challenge, which an MCP
client needs to find the Lab's sign-in; without such a door the 401 carries
no challenge. At `/api/mcp` every 401 carries it (no credential, an unknown
Lab key, an unknown or invalid token: the token's own
`error="invalid_token"` challenge when the door gave one, else the discovery
challenge), with `Access-Control-Expose-Headers: WWW-Authenticate` so a
browser client can read it; the value is the door's public metadata address
only. `tests/unit/mcp-route-challenge.test.ts` proves it at route level.
A live token of a registered OAuth door that is still refused (the person
left the organisation: `person_gone`; the person's access was withdrawn
after the token was issued: `unauthorized`; the token names no usable
organisation or person; the door is not registered for this route) answers
`401` with its machine code AND the door's
`Bearer resource_metadata="...", error="invalid_token"` challenge, on
`/api/v1` and `/api/mcp`, so an agent finds where to sign in again
(`refusedTokenChallenge` in `src/lib/bearer-door.ts`); a Lab without an OAuth
door keeps the plain `Bearer error="invalid_token"`.
`tests/unit/oauth-refusal-challenge.test.ts`. The door's machine endpoints (`/.well-known/oauth-authorization-server`,
`/.well-known/oauth-protected-resource`, `/oauth/register`, `/oauth/token`,
`/oauth/revoke`) are public by the frame (`FRAME_PUBLIC_PATHS`); a Lab never
lists them, and `/oauth/authorize` stays behind the Suite sign-in.
`tests/unit/bearer-verifiers.test.ts`, `tests/unit/public-paths.test.ts`,
`tests/unit/lab-extensions.test.ts`.

**Platform routes for callers of many organisations (check 35i).** The
machine door is per organisation; no key there ever reads across
organisations in one call. A Beyondles product that feeds or reads a Lab for
many organisations at once (an event relay, platform-wide figures) therefore
gets a Lab platform route instead, like the frame's `/api/platform/*`: listed
in the Lab-owned `src/lib/lab-platform-routes.ts` as literal
`{ id, keyVariable, reason }`, served at
`src/app/api/lab-platform/<id>/route.ts`, every exported handler starting with
`checkLabPlatformKey(request, "<id>")` (`src/lib/lab-platform-door.ts`):
`X-API-Key` against the route's own setting `LAB_PLATFORM_<NAME>_KEY`, constant
time; unset, shorter than 32 characters, shaped like a Lab key or a Beyondles
key, or equal to another key setting = `503`, never open. One key per route:
it opens no other route and no customer function (it is no Lab key, so the
machine door answers 401). Such a route never opens the machine door, is not
in the manifest or the MCP catalogue, and where it writes per organisation it
takes the organisation from a validated body field and names it in every
`where`. The middleware lets `/api/lab-platform/` through (the route checks
its key). Check 35i fails an unlisted route, a listed id without a route, a
handler that does not start with the key check, the machine door in such a
route, a bad or repeated key variable, a key variable missing in
`.env.example`, and the key check anywhere else.
`tests/unit/lab-platform-door.test.ts`, `tests/unit/lab-extensions.test.ts`.

**Suite unavailable is not signed out (check 35j).** `getSessionState()` and
`verifySuiteTokenState()` in `src/lib/auth.ts` answer `ok`, `signed-out` or
`unavailable`. `unavailable` means the Suite could not be asked (5xx, rate
limit, network error, no Suite configured); it is never cached. The frame
acts on it the same way everywhere: `requireSession` throws
`SessionUnavailableError` (the error page offers "try again", never a login
loop), the notification bell answers 503 `UNAVAILABLE`, and a forwarded Suite
token at an API door answers 503 `token_check_unavailable`. `getSession()` and
`verifySuiteToken()` stay and still say `null` for both. A Lab file that
answers 401 uses the state functions and answers 503 on `unavailable`; check
35j fails a file that answers 401 from `getSession()` or `verifySuiteToken()`.
A file whose every such result is read only through `?.` or `??` (a name or
address for display, after another check decided the 401) is not affected;
any branch on the result, a plain `.` read or an unassigned call still fails.
A Lab never asks the Suite's `/api/auth/me` itself. `signed-out` carries a
`reason` (`no_token`, `rejected` by the Suite, `invalid` token) that a Lab may
write into its own log line; it never changes the answer. "Signed in for
another organisation" is the Lab's own comparison of `session.organisationId`
with the organisation it expects, never a frame state. The platform gate
answers `unreachable` without a Suite address (`getLabGate`); for a person
`requireOrg()` then reports `denied: "unavailable"` (a configuration error of
this server, "try again"), never `"blocked"`, and asks neither the gate nor
the platform; a Suite that answers "closed" stays `"blocked"`
(`tests/unit/rbac-access.test.ts`). Nobody gets in either way. `loginUrl`
falls back to the plain Suite login when the return address is not a usable
local path. `tests/unit/session-unavailable.test.ts`, `tests/unit/auth.test.ts`,
`tests/unit/lab-extensions.test.ts`.

**Lab-owned stable error codes (check 35k).** A Lab whose programs or
screens already read its own error code (for example `owner_required`) lists
it once in the Lab-owned `src/lib/lab-error-codes.ts` as
`LAB_ERROR_CODES = { owner_required: 409 }`. A service then throws
`new ServiceError("owner_required", "...")`, and every door carries the code
unchanged: the HTTP body `{ error: { code, message } }` with that status, the
server action's `?error=<code>` and the tool text
`owner_required (HTTP 409): ...`. The frame files `service-errors.ts` and
`api-errors.ts` stay byte for byte; a Lab never keeps a second error type of
its own. Check 35k fails the file when it imports anything, when an entry is
not a literal `snake_case: status`, when the status is not 400, 403, 409,
422 or 503 (503 only for a feature this server is not configured for; 401,
404, 429 and the other 5xx belong to the frame, so not found stays neutral),
or when it lists a frame code again; a frame code also wins at run time.
The frame's `container_required` (status 400, for Labs that have not moved to
the access lists yet) leaves the HTTP door as
`invalid_request` by default; a Lab whose programs already read
`container_required` sets `LAB_CONTAINER_REQUIRED_CODE = "container_required"`
in the same file (check 35k accepts only these two literals). The neutral
`Not found.` text is not a Lab choice: refusal wording is not customer
behaviour, the code and status are.
A Lab whose public answer has another shape (`{ error: code }`) keeps that
contract until its owner decides otherwise; that is listed, not changed here.

**Extra rights in the tool description (check 35l).** When a tool's real call
needs a right the scopes do not carry (for example a publish right that a
token never has), the Lab names a synchronous rule for that tool in
`TOOL_EXTRA_RIGHTS` of the Lab-owned `src/lib/describe-extra.ts`. The frame's
`/api/mcp/describe` ANDs it with the scope check, so the rule can only turn
`available` to false, never open a tool; a rule that throws counts as no. The
real call keeps its own refusal. Check 35l fails the file when it imports
anything else (an import behind a comment, a bare `import "x"`, `import(`
or `require(` count too) than `import type` from `@/lib/api-auth`, uses
async, `fetch`, `process` in any form (`process["env"]` too) or
`globalThis`, or does not export `TOOL_EXTRA_RIGHTS`, and fails any other
file than the describe route that reads it. A Lab whose own door at `/api/v1`
is narrower than the one of the frame finds a fact on the caller:
`beyondlesKeyId` together with `via: "api-key"` (a Beyondles key sent as it is,
which the frame's door exchanged). Its rule answers no for what its own door
refuses. A key whose row names another `environment` than this deployment needs
no rule: `requireApiKey` refuses it like an unknown key, at every machine door
and in the description. A Lab that keeps no `environment` on its keys notices
nothing.

**One mail door (check 35m).** The platform mail door offers attachments (at
most 10, 7 MB in total, plain file names), the acting person's `userId` and a
status lookup per message. All three go through the frame's
`src/lib/platform/mail.ts`: `sendMail({ ..., userId, attachments })` and
`getMailStatus(messageId)`. Both take an optional third argument `env`
(the server settings to read the door from), so a job or test can inject its
settings next to `fetchImpl`; the reporting desk's emergency mail passes its
own. The door's status route answers only for a uuid (the `messageId` that
`sendMail` returned; other ids get 400 from the platform), so
`getMailStatus` refuses any other id before the call, exactly as the door
would (checked against platform-api `GET /api/mail/status/:messageId`: uuid
of the platform's own message only, never a provider message id). A Lab
that stored `sendMail`'s `messageId` passes it as it is; a 404 means the
platform no longer knows the message. A Lab test with ids
like `pm-1` uses uuids. Copies: `cc` and `bcc` (lists of `{ email, name? }`,
at most 50 each, checked and booked by the door) go through `sendMail` and
`sendCustomerMail` unchanged; without them no field is sent. The door has no per-call budget for mail, no
operator address and no frame-owned default sender; a Lab does not build one.
Mail to staff goes through the reporting desk (block 30), a sender name
through `sendCustomerMail`'s `sender.name`. Check 35m fails every file under
`src` other than `mail.ts` that calls `/api/mail/` itself. Checks 35m, 35o
and 35p are text rules: they catch the literal path and the split
`"/api/" + "mail/..."`; a path built from variables is left to the review. Tests:
`tests/unit/platform-mail.test.ts`.

**Loud mail door.** One switch, `PLATFORM_MAIL_ENABLED`
(`src/lib/platform/mail-door.ts`, frame file). With platform address and
key set: unset or empty is ON (the behaviour before the switch existed, so
a server without the variable keeps sending); `true`, `1`, `yes`, `on` are
on; `false`, `0`, `no`, `off` are off. `log`
sends nothing and answers `{ ok: true, mode: "skipped" }` with one log line
without addresses (a staging server may set it). Any other value is a
configuration error: it counts as off, `/api/health` reports `off` and the
production deploy stops naming the setting, never its value. Off: in a production process (`NODE_ENV` production, no local session
mode) every `sendMail` / `sendCustomerMail` then FAILS with `503
MAIL_DOOR_OFF` (the message names the setting, never an address or key), so
the Lab keeps its row and retries instead of losing the mail; locally and in
tests it is skipped. A missing platform address or key stays
`DOOR_NOT_CONFIGURED`. `/api/health` reports `mail`: `on`, `off` (also for
`log`) or `not_configured`, and the production deploy stops on it (section
7, `deploy.conf`). A Lab with its own switch or no-op mailer drops it and
uses this one. Reason: with the switch off a Lab marked every delivery
`skipped` and no signer got a link, silently. Unset means on because Labs
that ran before the switch existed have no such variable on their servers;
an "off unless true" default would have stopped their mail at the next
release.

**A skipped mail is not a sent mail (card #496).** `sendMail` (and
`sendCustomerMail`, which passes its answer on) answers
`{ ok: true, mode: "skipped" }` in two cases a caller cannot tell apart from
the answer alone: `log`, and off in a process that is not a production
process for the door. The job container (`toolchain`, where the host's cron
runs `npm run job -- <name>`) is such a process: only the `runtime` image sets
`NODE_ENV=production`, so off there is skipped, not `MAIL_DOOR_OFF`. A caller
that records a mail as delivered (a status `SENT`, a `sentAt`, a sequence step
marked done, a bell item "sent") therefore checks `mode === "skipped"` before
it writes, and leaves the record due without using an attempt: nothing went
out, and the same `idempotencyKey` sends it in the first run with mail on.
The switch holds for the whole process, so a batch job may stop sending at
the first skip. Examples: LeadLab's sequence sender, and the reminder jobs of
EventLab and FundingLab (#496). A test of such a caller includes the answer
`{ ok: true, messageId: null, mode: "skipped" }`.

**Three retention categories (check 35n).** Every tenant table with
personal data has exactly one entry in `src/server/retention/registry.ts`:
`RETENTION_REGISTRY` (kept N days after creation, period from a setting),
`RETENTION_BY_ROW_DATE` (each row carries its own "kept until" in
`dateColumn`; the nightly job redacts it once that date has passed, with the
same dry-run default and 10 % guard; every entry states a `reason` and a
`maxDays` upper limit from 1 to 3650, and the job also redacts every row
`maxDays` after its creation, so an empty or far-future date never means
"kept forever"; `rowDateProblems` checks the list in
`tests/unit/retention.test.ts`), or `LIFECYCLE_BOUND` (kept while the membership, `endsWith:
"member"`, or the organisation's use of the Lab, `"organisation"`, lasts; a
`member` table must have a `delete_rows` or `anonymise` entry in
`PERSON_PLAN`, the retention job never touches it). All three feed the
privacy note in `docs/RETENTION.md`. Check 35n fails a retention list
declared in any other file under `src` and a lifecycle other than `member`
or `organisation`. A retention rule per organisation (a period the customer
sets in the Lab) stores the resulting date on the row and uses
`RETENTION_BY_ROW_DATE`. Tests: `tests/unit/retention.test.ts`.

**Organisation member list (check 35o).** A Lab that shows the members of
the organisation (to grant one of them a Lab role before they ever opened
the Lab) calls `getOrganisationMembers(token)` from
`src/lib/platform-access.ts`, with the token from `getAuthToken()`. It asks
the Suite with the person's cookie, caches 60 s per token hash and answers
`{ mode: "suite", organisation, members }`, `{ mode: "local" }` in local
mode, or `{ mode: "unreachable" }` on any disturbance or without a Suite
address, never an empty list. The Suite decides who belongs to the
organisation; the list grants no access by itself, and the Lab keeps no
member table of its own beyond the rows it needs (a mirror is
`LIFECYCLE_BOUND`, check 35n). Check 35o fails any other file under `src`
that calls the Suite member route itself. Tests:
`tests/unit/organisation-members.test.ts`.

**Model catalogue and old model names (check 35p).** A Lab that offers a
model picker or holds model names from before the platform catalogue reads
the catalogue only with `listModels({ organisationId })` from
`src/lib/platform/models.ts` (`GET /api/llm/models`). It answers
`{ ok: true, models, mediaModels }` or a door failure, never an empty list.
Old names map in one place: `LAB_MODEL_ALIASES` in `src/lib/model-aliases.ts`
(Lab-owned), applied by `resolveCatalogueModel(name, models, LAB_MODEL_ALIASES)`
after the id itself and the platform's own `aliases`. A target that is not in
the catalogue gives null, and the platform then chooses by use case and level;
an id is never guessed. Prices in the catalogue never reach a customer
(section 9). Check 35p fails any other file under `src` that names the
catalogue route. Tests: `tests/unit/platform-models.test.ts`.

**Dev port of the MCP self-call (check 35g).** Without `MCP_SELF_BASE_URL`
and `PORT`, the MCP self-call goes to `http://127.0.0.1:<LAB_DEV_PORT>`.
`LAB_DEV_PORT` is declared once in `src/lib/lab.ts`; after `npm run rename`
set it to the Lab's dev port from the port map. Check 35g fails when it
differs from the port in package.json `"dev"` (`next dev -p <port>`), is
missing, or the dev script names no port: two Labs on one port would send
a key to the wrong Lab. `tests/unit/lab-extensions.test.ts`.

**Raw contract probe (blocks 25 and 27, one file).** A Lab that probes a
platform edge itself (one cheap real call to see the door answers) puts
that code in `src/lib/contract-check.ts`, and only there. In that one file
block 27 accepts a literal door path that is in `CONTRACT_PROBE_EDGES`
(`src/lib/platform/door.ts`: `/api/llm/complete`, `/api/embeddings`, and
`/api/llm/route`, the free routing question without generation),
block 25 accepts `maxTokens` from 1 to 8 (bounded cost; 9 to 1023 still
fail), and block 27 fails the file unless it calls `contractProbeAllowed()`,
which refuses in production unless the contract script sets
`CONTRACT_CHECK=1`. Any other path in it, or the same code in any other
file, still fails. The frame's own probe (`src/server/jobs/contract-edges.ts`)
is unchanged. `tests/unit/check-frame-code.test.ts`,
`tests/unit/contract-probe.test.ts`. The tiny cap is allowed, not required:
the probe may also send 1024 or more (a reasoning model answers empty below
that), and every other file, a `contract-check.ts` in another folder
included, keeps the floor of 1024.

**Media jobs, speech and music (check 35q).** Every media route of the
platform is named only by `src/lib/platform/media.ts`:
`generateImage` (optional `quality` `low`, `medium` or `high`, the door's
own field for OpenAI models; without it the door's default `medium` applies,
any other value is refused before the call), `transcribe`, `generateSpeech` (`POST /api/media/tts`,
text up to 5000 characters, optional voice name), `generateMusic`
(`POST /api/media/music`, prompt up to 2000), and the video jobs:
`startVideo` (`POST /api/media/video`, prompt up to 2000,
`durationSeconds` 3 to 15, `aspectRatio` 16:9 or 9:16, `resolution` 720p,
360p, 1080p or 4k, and a REQUIRED `callerKey`, the job's idempotency key:
a row id, 1 to 100 letters, digits and `. _ : -`), `getMediaJob(id)`,
`findVideoJob({ organisationId, callerKey })` and `downloadMediaJob(id)`
(a stream; `409 JOB_NOT_READY` before the job is done). Each sends
`useCase` and `level` (or a model the customer chose by name), never a
model id of the Lab. A failure is a typed result (`DOOR_NOT_CONFIGURED`,
`NETWORK`, `VALIDATION`, or the door's own code such as `QUOTA_EXCEEDED`,
`JOB_UNKNOWN`), never a throw. `startVideo` repeats only `503 QUOTA_BUSY`
by itself, which the door answers before anything runs (section 4.2): any
other 500 or 503 there may already have cost money; after a timeout ask
`findVideoJob` or start again with the same key (the door answers the
existing job, `reused: true`). A job id is checked before it goes into a
path. Usage figures in the answer are for the Lab's own logic, never for a
screen (section 9). Check 35q fails any other file under `src` (also one in
`src/lib/platform/`) that names `/api/media`, also split
(`"/api/" + "media/jobs"`); block 27 keeps pages and GET routes away from
the paying functions. `tests/unit/platform-media-jobs.test.ts`.

**The Lab's own addresses (block 29).** `src/lib/self-address.ts` (frame
file) has the two: `publicBaseUrl()` is NEXT_PUBLIC_APP_URL, for every
absolute link (mails, share links, embed snippets, callbacks); a public page
under a verified customer domain links relatively or to this address.
`selfBaseUrl()` is the address for a call of the Lab to itself inside its
container (the MCP self-call, an embed lookup in the middleware):
`MCP_SELF_BASE_URL` (the historic name of the one self-address setting),
then the loopback on `PORT`, then on `LAB_DEV_PORT`. It takes no request
and works in the edge middleware. This file is the only place under `src`
with a loopback literal; block 29 still fails a loopback literal anywhere
else (`src/lib/mcp/server.ts` included, it calls `selfBaseUrl()`) and every
request-derived address in this file too. A same-origin check compares with
`publicBaseUrl()` (and a verified customer domain), never with the request's
own origin: without NEXT_PUBLIC_APP_URL the middleware answers 503 anyway.
`tests/unit/self-address.test.ts`.

**Customer colours from data (block 13).** A colour the customer stored for
a stage, a label or a brand is data. A closed page renders it only through
`customerColourStyle(value, property)` (`src/lib/customer-colour.ts`) or
`<CustomerColour colour={row.colour}>` (`src/components/frame/CustomerColour.tsx`),
both frame files. The value must be a hex colour (`#rgb`, `#rrggbb`);
anything else gives no style, and the element keeps its Beyondles classes.
Block 13 fails every other colour in an inline style object of a closed
page (`style={{ background: stage.color }}`, a literal, a constant); a theme
variable (`"var(--bad)"`), `transparent`, `currentColor`, `inherit` and a
spread of the helper pass. A Lab that stored colours as NAMES of an older
palette (a word such as `blue`, or the Tailwind class string it was picked
with) lists each stored name once in `LEGACY_COLOUR_NAMES`
(`src/lib/customer-colour-names.ts`, Lab-owned): lower-case name to hex, so
old rows look as the customer saw them. Only `customer-colour.ts` reads that
table; check 35s fails an entry that is not `"name": "#hex"`, an import in
the table and any other file that reads it. New rows store hex. A migration
that converts the rows to hex is the other way.
`tests/unit/frame-design-components.test.ts`, `tests/unit/customer-colour-names.test.ts`.

**Confirm before a destructive action (block 13).** `<ConfirmForm>`
(`src/components/frame/ConfirmForm.tsx`, frame file) wraps the server action:
the button opens the frame dialog (shared `by-app-dialog` look), "confirm"
submits with `confirmed=yes`. Without JavaScript the form shows a required
check box with the same question and sends the same field. The server action
starts with `if (!isConfirmed(formData)) ...` (`src/lib/confirm.ts`), so
nothing runs without the yes, with or without JavaScript. All texts come from
the Lab's messages. `disabled` greys the trigger out (nothing opens or
submits), `triggerTestId` sets its `data-testid` for e2e tests.
`window.confirm` and a Lab's own dialog still fail. An
e2e test that accepted the native dialog moves to the in-page dialog.

**Share blocks and the palette.** The share blocks (`src/components/share`,
generated from beyondles-shared `share-ui`) still carry Tailwind palette
classes for their error and warning lines; block 13 skips generated copies.
The fix is in beyondles-shared 1.18.0 (three host names `content-error`,
`content-warning`, `surface-warning`; the template's `globals.css` defines
them already). A Lab takes it with the next shared sync, never by editing
the copy.

**Retired notification table (block 33).** A Lab that moved to `notify()`
may keep its old notification table only so the tenant export and the
deletion plans still cover the old rows until their retention ends. It lists
the model in `src/lib/retired-tables.ts` (Lab-owned, plain data,
`{ model, reason }`, reason one sentence). Block 33 then accepts that model,
and fails when code writes to it (create, update, upsert, raw INSERT or
UPDATE, an alias of the table), when `platform-export.ts` or
`platform-delete.ts` does not name it, or when the list holds a table that
is not a notification table. `tests/unit/notifications-check.test.ts`.

**Daily full backup (block 22).** The one supported way is the host's
encrypted call, one per part, each in its own command:
`/opt/scripts/pre-deploy-dump.sh dump "$BACKUPS/daily" -- docker exec <lab>-production-postgres-1 pg_dump ... -Fc`
for the database and
`/opt/scripts/pre-deploy-dump.sh dump "$BACKUPS/daily/files" -- tar -C /opt/<lab> -cf - storage .env`
for the files. The host encrypts (no plaintext fallback, there is no
`ALLOW_PLAINTEXT_BACKUP`), keeps at most 5 per folder and deletes them after
7 days. A dump or a tar of `.env` or the storage that only stands next to
the call (`echo ...; pg_dump`, `-- true && pg_dump`, after a comment) fails.
A longer keep time is not the Lab's to set (tenant deletion must reach every
copy). `tests/unit/check-frame-ops.test.ts`.

**Alert flags in a bash array (block 17).** `DESK=(--check ... --environment
"$ENVIRONMENT" --level 2)` with `"$MAILER" "${DESK[@]}"` passes when every
assignment of the array in the file is a whole list with the three flags. An
array that is emptied (`DESK=()`), partly set, changed by element, unset or
read from input does not count. An array may be built by spreading another
(`DESK=("${DESK_CHECK[@]}" --level 2)`): the spread counts only when the other
array is never changed, every assignment of it is the same list, and all of
them stand on earlier lines (bash reads it at that moment). The tests read
every shell script in `ops/`, `scripts/` and `docker/` that exists, as block 17
does. `tests/unit/alert-calls.test.ts`.

**Header dumps (check 35a).** Only real request headers count: `x.headers`,
`headers()` of next/headers, `new Headers(...)` and a variable assigned from
one of them, when iterated, spread into a list or passed to `fromEntries`.
A plain array that is merely named `headers` (CSV column names) passes.
`tests/unit/lab-extensions.test.ts`.

**Retired setting with an end date (block 4).** `PLATFORM_SSO_URL` became
NEXT_PUBLIC_PLATFORM_URL. Until 2027-01-31 (`RETIRED_ENV_GRACE` in
`scripts/support/frame-rules.mjs`, the same date for every Lab) ONE file
under `src` may still read it, as the fallback of NEXT_PUBLIC_PLATFORM_URL
(the file names both). A second file, a setting in `.env.example`, Compose or
CI, and every read after the end date fail. Tests that pin the fallback go
with it.

**Legal footer (block 30).** The shared footer of the frame carries the
imprint, privacy and terms links (`src/components/app-shell/Footer.tsx`,
public pages `PublicFooter.tsx`); the imprint page holds the company address
and contact. A Lab adds nothing of its own: no address line, no contact mail
of Beyondles in its pages. No relaxation of block 30.

**Customer domains for public pages (check 35f, narrow block 29 relaxation).**
A Lab whose public pages are opened under a customer's own domain switches
on `CUSTOMER_DOMAINS_ENABLED` in the Lab-owned `src/lib/customer-domains.ts`
and implements the synchronous `isCustomerDomain(host)` over a list of
domains the customer has verified (filtered by a `verified` flag). The
host comes only from the frame helper `src/lib/request-host.ts`: it reads
the plain `Host` header, never `X-Forwarded-Host`, lowercased, port
stripped, plain host names only. On a verified customer host the middleware
lets through only `LAB_PUBLIC_PATHS` (not the frame's public paths) and
sets `x-lab-host`; everything else answers 404, with or without a cookie.
On any other host a client-sent `x-lab-host` is dropped. The host is never
used for callbacks, mail or absolute addresses: only the middleware imports
`request-host.ts`. Check 35f fails a missing file, async, fetch, database
or door code in it, an enabled list without a property read of the verified
flag (`d.verified`; a bare variable named `verified` is no filter), and any
other importer of the helper. Domains the customer verifies at run time and
the Lab keeps in its database cannot be read on the edge: the Lab sets
`CUSTOMER_DOMAINS_FROM_DATABASE = true` (a literal) in the same file; the
middleware then forwards a host that is not the Lab's own (from
`NEXT_PUBLIC_APP_URL`) as `x-lab-host` on `LAB_PUBLIC_PATHS` only, and
the public page or route calls `resolveCustomerHost(headers, lookup)` from
the frame file `src/lib/customer-host.ts` with its own database lookup; only
a row with `verified === true` counts, anything else is no customer. Never
for sign-in, callbacks, mails or absolute links. Check 35f also fails a flag
that is not a literal and any other `src/` file that names `x-lab-host`.
`tests/unit/customer-host-database.test.ts`.
**Foreign hosts answer 404.** With either switch on, every host that is
not the Lab's own address (`NEXT_PUBLIC_APP_URL`) and not loopback
(`localhost`, `127.0.0.1`, `0.0.0.0`, where the container's own health check
arrives), verified or not, reaches only `LAB_PUBLIC_PATHS` and the frame
icons `/icon.png`, `/apple-icon.png`, `/icon-maskable.png`. Every other path
answers 404 in the middleware, before the machine routes (`/api/v1`,
`/api/mcp`, `/api/platform`, `/api/lab-platform`, `/oauth`,
`/.well-known`), before `/api/health` and before the sign-in redirect, with
or without a cookie or key. `/_next/static`, `/_next/image` and
`/favicon.ico` never run through the middleware (its matcher), so a public
page on a customer's domain loads its scripts, styles and images. Whether a
domain is a customer's is still decided by the page for public paths
(`resolveCustomerHost`). Reason: on a customer's domain the operator area
sent people to the Suite sign-in and the machine routes answered.
`tests/unit/middleware-customer-domains.test.ts`,
`tests/unit/middleware-customer-domains-database.test.ts`. Block 29 accepts the plain `host` read in
`src/lib/request-host.ts` only; `x-forwarded-*` there and `host` anywhere
else still fail. This is a narrow relaxation of rule 29 and is on the
owner's list. `tests/unit/customer-domains.test.ts` (kept by every Lab, block
1) calls `isCustomerDomain()` with unlisted hosts and expects false.
`tests/unit/request-host.test.ts`,
`tests/unit/middleware-customer-domains.test.ts`,
`tests/unit/lab-extensions.test.ts`, `tests/unit/check-frame-code.test.ts`.

**Groups only this Lab knows (block 31).** A Lab whose customers see rows
through a relation of their own does not write a second rule. A role in its
own tables becomes a principal: `src/lib/access/lab-principals.ts` answers
`group:<labkey>:...` for the asking person, once per request, and the list of
the thing carries an entry for that group. A single person who takes part (an
internal participant of a meeting) becomes an entry `user:<id>` of the thing.
Both are visible in the share dialog and can be taken away there, which a
hidden rule never was. The old `SEE_ONLY_RULES` of `src/lib/access-extra.ts`
went with the old rule; a Lab that still has the file moves its rules into
entries and groups first (`docs/ACCESS-LISTS.md`).

The same file exports what the dialog, the messages and the leaving of a person
need: `membersOf`, `labGroupLabels`, `checkLabGroups`, `labGroups`, `leaving` and
`personHadAccess`. The template leaves them `undefined`; `src/server/access`
passes them on. `GROUPS_WITHOUT_PERSON` in the Lab-owned
`src/lib/access/machine-groups.ts` names the groups that company keys and runs
without a person carry. The frame file `tests/support/lab-groups-check.ts`,
called in the frame file `tests/unit/access-wiring.test.ts`, refuses a search for groups without its
guard, and two different lists of names. How to write them:
`docs/ACCESS-LISTS.md`, "Groups only this Lab knows".

**What a Lab writes itself for the access lists (block 31).** The frame files
read these names, so a Lab that takes the frame has every one of them, also with
an empty value:

- `brainFollowers` in `src/lib/access/hooks.ts`: what of a type lies in The Brain.
  `{}` for a Lab that writes nothing there or has a delivery of its own.
  `memoryHooks` from the same file goes on every type with a follower.
- `audienceSources` in `src/server/access/sources.ts`: who may still see a thing
  when nobody is asking.
- `SEES_HIDDEN` in `src/server/access/sees-hidden.ts`: each function that reads
  the trash or locked rows, with its reason.
- `PAUSE_OPEN_DOORS` in `src/server/pause-open-doors.ts`: the doors that go on
  writing while an organisation moves, with reason and replay.
- `labPrincipals`, `ADMIN_LIKE_GROUPS`, `membersOf`, `labGroupLabels`,
  `checkLabGroups`, `labGroups`, `leaving` and `personHadAccess` in
  `src/lib/access/lab-principals.ts`. Without groups of its own a Lab leaves them
  as in the template. No frame file imports the last six by name.
- `GROUPS_WITHOUT_PERSON` in `src/lib/access/machine-groups.ts`.
- `neverWrote` in `src/lib/access/hooks.ts`, on every follower without
  `entriesOf` whose type never wrote into The Brain (section 4a).
- `brainToday` per type, and `MADE_TODAY`, in
  `tests/access-migration/migration-map.ts`: where the old code wrote a thing in
  The Brain.
- The calls of `brainMapProblem` and `markAfterMove` in
  `tests/access-migration/open-writes.ts`, and `startFollower` handed to
  `runWithOpening` in `tests/access-migration/run.ts` (both held by
  `tests/unit/parity.test.ts`). A Lab with a delivery of its own hands the same
  ids to that instead.

**What a Lab misses in the shared package or the template** is reported with the
exact signature and built once (contract 24z.20 i). Until then the Lab keeps a
small function of its own in ONE file whose first line says which shared
function replaces it; it only reads, or it writes through the shared functions.

## 8. What the frame does NOT do

It does not write your product. Replace `Note` with your objects, give each
of them the access fields of migration 0004 and an entry in
`src/lib/access/registry.ts`, add each function to the functions manifest with
its route and tool (or a written exclusion), add every new tenant table to
the export. `npm run check:frame` and the unit
tests tell you when you drifted. A real Lab that still carries an unchanged
example file of the template fails block 8: replace `Note` with your objects
or delete it.

It never needs a Lab to edit a frame file to get green. When a frame file
truly blocks you, write the reason into `docs/OFFEN.md` and stop; the fix
goes into the template and reaches every Lab from there.

## 9. What the customer sees (learnings of November 2026)

Each rule below comes from a real case in a running Lab. Sections 1 to 8
keep their numbers; these are new.

### 9.1 Usage: shown only in the Suite, never money or tokens

Decision of the company (2026-11-20, sharpened 2026-11-30): Beyondles sells
business software at one total price. AI cost is not passed through and
never displayed, and usage of the package is shown in one place only: the
Beyondles Suite.

- A Lab shows NO usage figure: no percentage, no meter, no tile. Usage,
  package and limits are the Suite's to show. A Lab never calls the Suite's
  usage endpoint (`/api/platform/usage-status`).
- No cost, no token count and no euro amount on any screen, in any `/api/v1`
  answer or in any MCP tool result. Internal cost booking and caps the
  customer sets (a daily ceiling, a maximum answer length) may stay.
- Refusals of the AI door because the package is used up: section 4.1.
- **Checked by** `npm run check:frame`, block 15, which FAILS: a field of the
  three doors (`src/server/schemas`, `src/app/api/v1`, `src/lib/mcp`) or a
  message key named like cost, euro, cents or token counts, a message text
  with a euro amount or tokens, and any use of the Suite usage endpoint or of
  the removed usage helpers in `src/` (rule in
  `scripts/support/customer-surfaces.mjs`). Names of caps (`max...`,
  `...Limit`, `budget...`) are not flagged.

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
- **Links in mails act only on POST** (rule R43). A confirm or unsubscribe
  link opens a page on `GET` that says what will happen and acts only when
  the person presses the button (`POST`). Mail scanners open every link; a
  `GET` that acts confirms or unsubscribes people who never clicked.
- **Mail language** (rule R44): the person's stored language setting, else
  the language of the request that caused the mail, else English. Counts in
  texts use ICU plurals, never "1 items".
- For the Suite to show the mail-domain section for the Lab, its key must be
  in `SENDING_LAB_KEYS` (beyondles-suite `lib/admin-settings-nav.ts`).
- Reference: AdvisorLab `settings.sender.email` (PR #206).

### 9.4 Erasure by the customer

- A Lab that stores personal data of the customer's own visitors, contacts,
  guests or leads lets an owner or product admin erase, from inside the
  Lab and on all three doors: ONE record, and EVERYTHING of one person (the
  identifier, for example the e-mail address, goes in the request body,
  never in the URL or query string).
- Who may: a person who sees the thing AND owns it or is a product admin
  of the Lab. The level `change` is not enough. Refused: company keys, jobs,
  and every chat, agent and run (also one acting for the owner). The same function hides the button and refuses in the
  service: `mayEraseSubjectData` / `erasureRefusal` in
  `src/lib/subject-erasure.ts`, called with the actor, the thing and the thing
  it lies in (`openThing` returns both). In the service,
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
  or a comma. An en dash is a range, and allowed, only between digits, times
  or dates ("9–17", "09:00–17:00") or between two placeholders whose names
  form a known pair, case-insensitively: from/to, start/end, min/max, von/bis,
  also inside a longer name ("{from} – {to}", "{startDate} – {endDate}").
  "{name} – {type}" is punctuation and fails block 15. No arrows ("→", "->") in prose: say it in words.
  A change between two values (a stage change in a digest line) is written
  with words around the two placeholders, never with an arrow between them:
  English "{name} moved from {from} to {to}", "{name} is now {to}"; German
  "{name}: von {from} zu {to} verschoben", "{name} ist jetzt {to}". The rule
  stays as it is; a test that pins the old arrow text changes with the text.
- English alongside German, same keys, same meaning.
- **No raw server sentence** (rule R45). A screen never shows
  `error.message` or a text that came from the server or the door; it maps
  the error code to a message in `messages/`.
- **Dates and counts** (rule R46). Dates and times show in the
  organisation's time zone; counts use ICU plurals in both languages.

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
- **Forms keep what was typed** (rule R47). On an error the input stays in
  the form; a button shows that it is working and is disabled meanwhile, so
  a double click sends once.
- **Checked by** `npm run check:frame`, block 15, which FAILS: a dash used
  as punctuation or an arrow in a message text. The rest is the review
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
  the web process (`src/instrumentation.ts`, never the worker route), only
  AFTER the self-registration (`registerInBackground()`) has answered: the
  door refuses a Lab that is not yet a product in the platform registry, and
  the shared helper does not retry that refusal. The step never blocks the
  start and never throws (one warning line instead); a send
  with a type that is not registered is refused. The template ships one
  placeholder type (group `example`); a real Lab replaces it, `check:frame`
  fails a Lab that still has it. It lives next to `src/lib/` and not in
  `src/lib/notifications/`, because the sync owns that folder and deletes
  every file in it that is not part of the module.
  A Lab with no internal member event deletes the list, its test and the
  registration in one commit (the type list must have at least one type); the
  bell stays. The registration is the block `if (process.env.NEXT_RUNTIME ===
  "nodejs") { ... registerNotificationTypes ... }` in `src/instrumentation.ts`,
  which adds the step to `afterRegistration`. The edit removes exactly: that
  block, the `//` comment lines right above it (`// Notification types (item
  5) ...`), and item 5 of the header comment (from ` * 5. The notification
  types` to the end of the comment), so no comment still claims that types are
  registered. Everything else stays, including `afterRegistration` (then
  empty) and `void registerInBackground().then(...)`. This is the ONE edit of a frame file that
  `CLAUDE.md` section 1 allows; deleting only the file breaks the build (the
  dynamic import) and block 33 of `check:frame`.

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

Checked by `npm run check:frame` block 33 (rule in
`scripts/support/notifications.mjs`, tests in
`tests/unit/notifications-check.test.ts`): the mandatory files, the shared
module in the manifest, `notifications` on `AppShell`, the public path, the
registration at start, the route without settings routes; and findings for
ntfy, `web-push`, a service worker or push subscription, an own call of
`/api/v1/notify` (the preference store under `/api/v1/notify/preferences`
sends nothing and stays allowed), a prisma model that looks like an own notification, inbox or
push-subscription table, and the template's example group in a real Lab.
`tests/unit/notification-types.test.ts` holds the type list (hash, names, texts,
bell-only defaults) and checks that every type a Lab sends is registered and
every registered type is sent; `tests/unit/notifications.test.ts` holds the bell
wiring and the route.

### 9.8 Consent and cookies

- **Consent lives on the server** (rule R48). Where an action needs a
  person's consent (a newsletter, a recording, a data transfer), the Lab
  stores the consent with its time and text version on the server and reads
  it before the action; a retry keeps it. A tick box that only exists on the
  screen proves nothing later.
- **No extra cookies** (rule R49). Public pages of a Lab set no cookie that
  is not strictly necessary; the Lab itself reads the Suite's sign-in cookie
  and `NEXT_LOCALE` and sets no tracking or analytics cookie.

## 10. The rule book: every rule, its reason, what enforces it

Ids never change and are never reused. A block id is the block of
`scripts/check-frame.mjs`; an `R` id is a rule that a test, a CI job or the
review enforces. A rule that a script can decide belongs in a block or a
test; only the rest is review.

**How the frame check works.**

- A frame file changes only by copying the template's version of it. A Lab
  that needs something else writes it into `docs/OFFEN.md`; the change is
  made in the template and reaches every Lab from there. The unit test of the
  file comes along in the same commit: block 18 lists one `*.test.ts`,
  `tests/unit/access-wiring.test.ts`, because a Lab that lacks it gets no sign of
  what it forgot. Beyond that only the helpers `brain-after-move.ts`, `brain-wiring-check.ts`, `hidden-check.ts`, `lab-groups-check.ts`,
  `made-from-check.ts`, `outside.ts`, `pause-check.ts`, `people-check.ts`, `pointing-probe.ts` and
  `registry-imports.ts` in `tests/support/`, and
  the Lab's older copy tests the older rule and goes red. For
  `src/lib/platform/register.ts` that makes three files: the file itself,
  `scripts/support/frame-manifest.json` and
  `tests/unit/platform-register.test.ts`, plus every other frame file that
  block 18 then names. The template's manifest may already carry newer
  digests of them (for example `src/lib/platform/llm.ts` and
  `src/lib/platform/media.ts` when the Lab's copies are older), so copy
  those from the template in the same commit until block 18 passes.
- Before a Lab takes the frame, run
  `node <template>/scripts/support/frame-manifest.mjs --list --root <lab>`: one
  line per frame file, `same`, `changed`, `missing` or `allowed edit`, by the
  comparison of block 18. `--show <file>` prints the template's file with the
  Lab's names, `--json` gives the list as data. It writes nothing and always ends
  with 0, unless it is refused (1) or called wrongly (2). It does not name extra
  files in the Lab's `scripts/support/`; block 18 does.
- Every block prints one line: `[<id>] ok`, `[<id>] FAIL (<n>)` with its
  findings, or `[<id>] skipped: <reason>`. "Skipped" is never "passed": the
  last line is `Frame check passed.` or names every skipped block
  (`Frame check passed (skipped: 8, 10b).` in the template repo), and
  `Frame check FAILED:` when a block fails. A block that crashes counts as
  failed. Exit code 0 = passed, 1 = at least one finding, 2 = wrong usage.
- Run the newest check against any Lab from a fresh checkout of the
  template: `node <template>/scripts/check-frame.mjs --root <lab>`. The
  check compares the Lab with its OWN data files (`doors-pins.json`,
  `frame-manifest.json` next to the running script), so a fresh template
  measures the Lab against the newest frame. Add `--json` for a
  machine-readable result
  (`{ root, profile, git, release, passed, blocks: [{ id, title, status, findings, reason }] }`)
  and `--release` (or run it in a PR to `main`, `GITHUB_BASE_REF=main`) for
  the release-only rules.
- When `--root` is the top of a git checkout, only files tracked by git are
  scanned (a new file counts once it is staged); a folder that is not a git
  checkout is scanned as a whole tree and the run says so in a note line.
- Only two blocks may skip: 8 in the template repo itself, and 10b in the
  template repo or outside a release check. The driver enforces it: a skip
  from any other block is a FAIL, and `--json` lists the skipped blocks in
  `skipped` (`passed` is true only when every other block is ok). The
  template repo is recognised by its repository (`GITHUB_REPOSITORY` in CI,
  else the git remote `origin`), never by an unrenamed `package.json`: a Lab
  that keeps the template's name runs block 8 and fails it.
- The check never follows a symlink: a tracked symlink fails block 2, and
  every read refuses a path whose real location is outside the Lab.

### 10.1 Blocks of `npm run check:frame`

- **0 Driver.** Runs every block, prints its status, `--root`, `--json`,
  `--release`; scans only files tracked by git when `--root` is a git
  checkout (an ignored local `.env` does not fail, a committed one does),
  else the whole tree with a note. Why: a check that stops at the first
  finding or counts a skipped block as passed hides failures. Enforced by:
  `tests/unit/check-frame-*.test.ts`.
- **1 Mandatory files.** Every frame file exists and is not empty, including
  `src/lib/lab.ts`, `src/lib/scopes.ts`, `src/lib/rate-limit.ts`,
  `src/lib/platform/customer-mail.ts`, `src/lib/subject-erasure.ts`,
  `src/lib/platform-reassign-auth.ts`, `src/app/api/v1/openapi.json/route.ts`,
  `tests/unit/platform-export-coverage.test.ts`, `tests/unit/scopes.test.ts`,
  `tests/unit/deployment-env.test.ts`, `public/icon-maskable.png` and the
  licences of the bundled fonts (`src/app/fonts/OFL-Inter.txt`,
  `src/app/fonts/OFL-Poppins.txt`), the key areas and the function
  catalogue (`src/lib/areas.ts`, `src/server/function-catalogue.ts`,
  `src/lib/platform/function-catalogue.ts`,
  `src/app/api/v1/functions.json/route.ts` and their two tests), the cookie
  helper `src/lib/session-cookies.ts` with its test, and the bell's route
  `src/app/api/platform-notifications/[...path]/route.ts` with
  `tests/unit/notifications.test.ts`. `ops/cron/expire-notes.sh` is
  required only while `prisma/schema.prisma` still has the Notes example (a
  `model Note` or a table mapped to `notes`; owner decision of 2026-12-01):
  the example's expiry job needs its scheduled caller, a Lab without notes
  needs neither. `src/lib/notification-types.ts` is not
  in the list: a Lab without member events deletes it (block 33). The list
  never contains
  `src/app/(app)/loading.tsx` (block 13 forbids it). Why: a missing or empty
  frame file switches off the guarantee it carries without any test
  noticing. Enforced by: check block 1.
- **2 Forbidden files and the repo root.** No `ecosystem.config.js`, no
  tracked `.env`, `.env.local` or other `.env*` file except `.env.example`;
  only known files and common tool settings at the repo root
  (`*.config.{ts,mjs,js,cjs,json}`, `tsconfig*.json`, `components.json`,
  `.nvmrc`, `.npmrc`, `.editorconfig`; tracked files only, so an ignored
  local file does not fail); a document at the root belongs in `docs/`; no
  tracked symlink. Why: secrets never go into git, an unknown root file is
  clutter or a shell mishap (block 21 catches the mishap names), and a
  symlink can point the check at a file outside the Lab. Enforced by: check
  block 2.
- **3 CI.** `ci.yml` has the job `Quality Gates · app` with type check, lint,
  unit tests, build and `check:frame` as commands of its `run:` steps
  (arguments and `&&` chains count, an `echo` does not), and the job
  `migrations`; it calls the
  shared quality gates; `pull_request` has no branch filter; no workflow has
  `continue-on-error: true` or `if: false`. Core products name
  `beyondles-shared/check@v<declared version>`. The step of the shared check
  names the Node of production, `with: { node: "22" }`, the major of
  `engines.node`, so it finds calls that this Node does not have. Why: a soft or
  filtered gate lets failing code merge. Enforced by: check block 3
  (`tests/unit/ci-node.test.ts`).
- **4 No provider.** No AI or mail SDK and no Google or Microsoft account SDK
  in any `package.json`; no provider key or mail setting, also commented out
  as an assignment; no retired variable; no provider host in code, scripts,
  `ops/` or `docker/`; Compose never passes `JWT_SECRET` or
  `ALLOW_LOCAL_JWT` (also in list syntax); `start` never uses `next start`.
  Why: AI, mail and connections go
  through the platform, which holds the keys, caps the cost and keeps the
  audit. Enforced by: check block 4.
- **5 Platform variables.** `.env.example` has the lines
  `NEXT_PUBLIC_PLATFORM_URL=`, `NEXT_PUBLIC_APP_URL=`, `PLATFORM_API_URL=`,
  `PLATFORM_API_KEY=`, `PLATFORM_EXPORT_KEY=`, `PLATFORM_DELETE_KEY=`,
  `PLATFORM_REASSIGN_KEY=`, `BRAIN_API_URL=`, `ON_BEHALF_ISSUER=`,
  `MCP_SELF_BASE_URL=` and the three rate limits, never with `0`, and never
  `JWT_SECRET` or `ALLOW_LOCAL_JWT`. Why: a server set up from the example
  gets every key it needs and no development switch. Enforced by: check
  block 5.
- **5b One key per purpose.** Compose passes `PLATFORM_DELETE_KEY`,
  `PLATFORM_REASSIGN_KEY` and the three rate limits; the delete check never
  reads the export or reassign key, the reassign check reads only its own,
  the export check reads neither; `organisation/route.ts` exports `DELETE`.
  Why: a key that falls back to another lets one leaked key do three jobs.
  Enforced by: check block 5b.
- **5c One on-behalf verifier.** `src/lib/platform/on-behalf.ts` is exactly
  the re-export of the shared verifier. Why: a second verifier checks tokens
  differently from every other product. Enforced by: check block 5c.
- **5d Doors copy pinned.** `src/lib/doors` equals the digest set of its own
  declared version in `scripts/support/doors-pins.json` (section 5.3). Why:
  the shared drift check does not run outside the organisation; this one
  always does. Enforced by: check block 5d.
- **5e Shared versions consistent.** Every module's `.shared-version`, the
  manifest version and every `beyondles-shared/check@v<x>` agree (before the
  release tag exists: the commit of the digest set, section 5.3), and the
  manifest declares only the known modules at their fixed destinations
  (doors, app-shell, platform-client, brain-client, share-ui,
  notifications, advisor-chat, oauth-door, standards-client; the product
  modules of beyondles-shared with their default destinations). Only those
  folders count as generated and are left out of the code rules. Why: a Lab
  half on one version and half on another passes each check alone and
  breaks at run time, and an invented module would hide the Lab's own code
  from every rule. Enforced by: check block 5e.
- **6 No production Suite in code.** No literal or concatenated
  `beyondles.ai/api/auth/me` and no `?? "https://beyondles.ai"` fallback in
  `src/`, `mcp/`, `scripts/`. Why: a staging Lab must never sign in against
  production. Enforced by: check block 6.
- **6b Self-registration.** `src/instrumentation.ts` calls
  `registerInBackground()` and `register.ts` posts to `/api/registry/self`.
  Why: without it the Suite never lists the Lab. Enforced by: check block 6b.
- **7 Both languages.** `messages/de.json` and `messages/en.json` have the
  same keys and no empty text. Why: a missing key shows a raw key to a
  customer, an empty text shows nothing. Enforced by: check block 7 (keys
  and empty texts) and `tests/unit/locale.test.ts`.
- **7b Formal German.** No "du" or informal plural in `messages/de.json`.
  Why: the whole platform addresses customers with "Sie". Enforced by: check
  block 7b and `tests/unit/i18n.test.ts`.
- **8 Renamed and example replaced.** A real Lab carries no template key or
  display name (the words `example` and `lab` written together, in any case;
  spelled apart here so that `npm run rename` leaves this sentence naming the
  template) outside the generated shared copies, and no template example
  file with its unchanged template content, none of the four icons is still the
  template's and `design/app-icon.svg` no longer holds the template
  placeholder. Why: leftovers ship the template's demo object and icon to
  customers. Enforced by: check block 8 (skipped in the template repo).
- **9 No swallowed failure.** No empty `catch`, no `.catch(() => {})`,
  `.catch((e: unknown) => {})`, `.catch(async () => {})`,
  `.catch(() => undefined)` or `.catch(() => void 0)`, no `|| true` in `src/`, `scripts/`, `ops/`,
  `mcp/`, `docker/` (generated shared copies excepted). **A catch that
  carries a written reason passes** (owner decision of 2026-12-01): its body
  holds a comment that states the reason as a sentence, for example
  `// Storage is blocked in a private window; the list still works without it.`
  The check takes placeholder words out wherever they stand ("ignore",
  "swallow", "intentionally", "noop", "fine", "ok", "safe", "expected",
  "nothing", "error", "exception", ...) and then needs at least four
  distinct words of two letters or more, at least two of them outside a
  small filler list ("it", "is", "this", "the", "we", "to", "here",
  "anyway", "always", ...), and at least two distinct words of four letters
  or more outside that list. So "ignore", "noop", "best effort", "ignore it,
  it is fine", "We intentionally swallow this error", "do nothing on
  failure here", "a b c d", a tool
  directive such as `eslint-disable` or an empty comment is no reason and
  still fails, and so does a to-do marker anywhere in the comment. `.catch(() => undefined)` has
  no body for a reason: write `.catch(() => { /* reason */ })` (a comment
  right before the returned value, `.catch(() => /* reason */ null)`, counts
  too; one after the call does not). A fallback value the caller then
  checks, such as `res.json().catch(() => null)` for a body that may not be
  JSON, is handling and passes. Why: a
  swallowed failure is a job that reports success while it did nothing; a
  written reason lets the reviewer see that the silence is intended (a
  storage write in a private window, a cleanup after the client left).
  Enforced by: check block 9 (rule in `scripts/support/frame-rules.mjs`,
  `catchReason`).
- **10, 10b, 10c, 10d Docs.** Four blocks. (10) every file in `docs/` is
  generated or has `Checked on: YYYY-MM-DD`, `docs/OFFEN.md` is the one
  open-items file and `docs/HANDOVER.md` has `## Not tested`; (10b, release
  check of a real Lab only) that section holds at least one line `- ...` and
  differs from the template's text; (10c) no doc, `README.md`, `CLAUDE.md`,
  `AGENTS.md`, `.env.example`, file under `ops/` or `docker/` or the rename
  script names a server that is not a Lab host (the exact phrases are kept
  in the check as digests; a single word alone passes); (10d) no reason in
  `docs/EXCLUSIONS.md` says "not built" or "backlog". Why: an undated doc
  lies after the next change, an empty "Not tested" claims everything was
  tested, and an exclusion is a decision, not a to-do. Enforced by: check
  blocks 10, 10b, 10c and 10d.
- **11 No model keys in the Lab.** No `PLATFORM_LLM_*` setting outside
  `src/lib/platform/`. Why: model choice and keys live on the platform.
  Enforced by: check block 11.
- **12 Pinned images.** Third-party images in the Dockerfile, Compose and CI
  are pinned by digest. Why: a moving tag changes the image under a running
  Lab. Enforced by: check block 12.
- **13 Closed-pages design.** Section 3a. The colour rules apply only to
  the pages behind the login and their components (owner decision of
  2026-12-01). Raw hex and inline colour functions fail on the closed-pages
  surface (`src/app/**/*.tsx`, `src/components/**`, every stylesheet under
  `src/`); Tailwind palette classes and values and arbitrary colour classes
  fail anywhere in `src/`. Out of scope, read by the check: (a) a file under
  `src/app` whose address (route groups and slots taken out) lies under a
  public path of `PUBLIC_PATHS` in `src/middleware.ts`, such as a public
  page rendered with inline styles; (b) HTML mail templates, report
  renderers and embeddable scripts, recognised by a folder (`emails/`,
  `mail/`, `mailer/`, `embed/`, `embed.js/`) or a file name
  (`mail-theme.ts`, `email-layout.ts`, `report-render.ts`,
  `pdf-template.ts`, `embed.js`); (c) embeddable widget assets: a
  `widget`/`widgets` folder or file name exempts a script or stylesheet
  (`widget.css`, `widgets/loader.js`), never a React component (`.tsx`,
  `.jsx`), since a dashboard tile is a closed component whatever its name.
  Three things close the exemptions: nothing inside `src/app/(app)/` is ever
  out of scope (its layout requires access, so a page there is closed
  whatever its name and whatever `PUBLIC_PATHS` says); a page or component
  anywhere else under `src/app` is out of scope only under a public path,
  never by its folder or file name (the middleware protects every other
  path, so `src/app/mail/page.tsx` is a closed page; the names in (b) and
  (c) exempt only non-component files there, such as
  `src/app/embed.js/route.ts`); and a file that a closed page or a closed
  component imports (`@/` or relative, followed through every further
  import, also through an in-scope helper that re-exports it) keeps every
  colour rule; its finding says "is used by the closed page ...". Only
  imports that can carry a colour to a page count: a type-only import or
  re-export (`import type`, `export type`) is not followed, and the walk
  never enters server code (a file under `src/server/`, a file that starts
  with "use server", a file that imports "server-only"), so a mail template
  behind a server action stays out of scope. A server helper that returns
  class names to a page is a review finding. Mail and report code under
  `src/lib` and `src/server` was never on the surface. A CSS mask and
  relative colour syntax (`oklch(from currentColor ...)`) pass; a mask
  declaration is read as one unit up to its `;`, so black on the
  continuation lines of a multi-line gradient passes, also in a custom
  property that a mask declaration reads with `var(--name)` and no visible
  declaration reads. A `dark:` class is `dark:` followed by a utility; an
  object key `dark: "#..."` is no class. Why: every Beyondles page behind
  the login looks and behaves the same, and a group-wide loading boundary
  turns a 404 into a 200. Enforced by: check block 13.
- **14 Memory door.** The shared Brain client and the wrapper exist, every
  manifest entry declares `memory`, and once a function writes, every delete
  path forgets, the hooks of the access registry included (section 4a). In a Lab
  with `brainHooks(` a direct `remember(` or `enqueueRemember(` needs
  `WRITES_TO_THE_BRAIN_ITSELF` with its reason. Every forget names its reason,
  and a declared write of `question` is refused. Why: a deleted record must not
  live on as knowledge, and nothing is written past the list. Enforced by: check block 14.
- **15 Customer surfaces.** No token count and no cost, euro or cents name
  tied to usage, AI, model, credit, door or platform on the three doors and
  in the messages, no message text with a token count or a euro amount of AI
  use (the customer's own business money, such as an event budget, passes),
  no dash as punctuation and no arrow in message
  texts, no use of the Suite usage endpoint or the removed usage helpers
  (section 9.1, 9.6). Why: customers never see money or costs, and usage is
  shown only in the Suite. Enforced by: check block 15.
- **16 Jobs report.** Every scheduled job runs through the job frame and
  reports to the reporting desk (section 7b). Why: a job nobody hears from
  fails unnoticed. Keys spread into `JOBS` (`...INTAKE_JOBS`) from a
  constant object, here or in an imported file, count; a spread the check
  cannot read fails. Enforced by: check block 16 and `tests/unit/jobs.test.ts`.
- **17 Alert client calls.** Every call of the server alert client passes
  `--check`, `--environment` and `--level` (section 7b). Why: without them a
  staging failure pages as a production emergency. Enforced by: check
  block 17.
- **18 Frame integrity.** Every file listed in
  `scripts/support/frame-manifest.json` exists and matches the template's
  digest after the Lab's name is normalised (the auth, access, door, job,
  alert and erasure frame files, the frame routes and pages, the three
  workflows, the two door-contract probes `src/server/jobs/contract-edges.ts`
  and `scripts/simulate.ts`, the test `tests/unit/access-wiring.test.ts` (what a Lab wires itself and can
  forget), `tests/unit/brain-address.test.ts`, the connections client
  `src/lib/platform/connections.ts`, the company keys
  `src/server/access/keys-without-maker.ts`, the test helpers
  `brain-after-move.ts`, `brain-contract.ts`, `brain-wiring-check.ts`,
  `fake-brain.ts`, `hidden-check.ts`, `lab-groups-check.ts`, `made-from-check.ts`, `outside.ts`,
  `pause-check.ts`, `people-check.ts`,
  `pointing-probe.ts` and `registry-imports.ts` in `tests/support/`, `scripts/rename-lab.mjs`, the frame check
  itself with every `scripts/support/*.mjs` and `doors-pins.json`, and
  `LICENSE`). Not in the list, each for a reason written in
  `scripts/support/frame-manifest.mjs`: `src/lib/public-paths.ts` and
  `src/lib/lab-error-codes.ts` (the Lab's own public paths and error codes),
  `src/lib/scopes.ts` (the Lab's scopes),
  `src/lib/access/registry.ts`, `lab-principals.ts`, `machine-groups.ts`, `labels.ts` and `hooks.ts`
  (the Lab's things, groups and what follows a change),
  `src/server/access/sources.ts` (who this Lab asks about people) and
  `tests/access-migration/` (its own move),
  `src/server/access-exclusions.ts`, `access-unfiltered.ts`,
  `access/sees-hidden.ts` and `pause-open-doors.ts` (the Lab's exceptions, each with its reason), `src/lib/audit.ts` (the Lab's default
  object type), `src/lib/platform/access.ts` (the Lab's object types),
  `src/lib/platform/memory.ts` (the Lab's memory reference prefixes),
  `src/server/jobs/heartbeat.ts` (the Lab's scheduled jobs), `docker/`,
  `ops/`, `.env.example`, `src/app/globals.css`, `src/lib/lab.ts`,
  `src/lib/lab-nav.tsx` and the generated shared copies (blocks 5d, 5e).
  `scripts/support/` holds the template's files only: an extra file there
  fails (no rule checks that folder). The shared check release in `ci.yml`
  (`beyondles-shared/check@v<x>`, or a full commit) is normalised before
  hashing, so a Lab on another shared release keeps the same digest; block 5e keeps that release
  one version. Also not in the list: `src/lib/areas.ts`,
  `src/lib/notification-types.ts` (the Lab's own areas and types) and
  `src/server/function-catalogue.ts` (its `vocabulary`). Pinned since the
  key areas and the notification door: the cookie helper, the catalogue
  publisher, `GET /api/v1/functions.json` and the bell's route. **The one
  allowed edit** (section 9.7): a Lab without member events removes the
  notification-types block from `src/instrumentation.ts`; the manifest
  holds that file's digest with the block, the comment lines above it and
  item 5 of the header comment removed as well (blank lines ignored), and block 18 accepts it only while
  `src/lib/notification-types.ts` does not exist and nothing in the file
  calls `registerNotificationTypes`. Any other change fails, with a message
  that names the allowed edit.
  These are still frame files: never change them except where the Lab fills
  its own list, and other blocks check their rules. Why: a frame file edited
  in one Lab needs one fix per Lab forever. Enforced by: check block 18.
  For a Lab whose release 1 of the move to the access lists goes to `main`
  alone there is a frame list of its own: `release-1/README.md`.
- **19 Runtime pins.** Section 7. Why: a build on another Node or npm major
  produces another lockfile and another image. Enforced by: check block 19.
- **20 No build-time downloads.** Section 3a. Why: a build that downloads
  fonts fails when the download fails. Enforced by: check block 20.
- **21 Repo hygiene.** Section 7. Why: a dump or an `.env` in the image is a
  data leak; a stray file from a shell mishap or an empty file is a broken
  commit. Enforced by: check block 21.
- **22 Deploy scripts.** Section 7. Why: a silent lock skip leaves a merge
  undeployed, a plaintext dump leaks every tenant, a seed overwrites real
  data, `docker restart` keeps the old settings and `git clean` deletes the
  `.env`; a service missing from `ops/deploy/deploy.conf` keeps old code
  against a migrated database, and a Lab that sends mail must not go live
  with the mail door off. Enforced by: check block 22 (and block 18 for the
  two scripts).
- **23 Compose.** Section 7; the services of all `docker/*.yml` files are
  read together, so an override file needs no settings of its own. Why: a service without restart, health check
  or memory limit takes the host down with it; an open port or a socket
  mount bypasses the tunnel and the container boundary. Enforced by: check
  block 23.
- **24 Migrations.** Section 7, with the closed baseline
  `prisma/migration-baseline.json` for duplicates that are already applied
  (exact folder names, only folders that exist and share their number,
  only folders already on the base branch in a pull request, on develop in
  a release pull request from develop; a new duplicate still fails). Why: two migrations with one number apply in
  an order nobody chose, and renaming an applied one runs it again.
  Enforced by: check block 24.
- **25 Token floor.** Section 4. Why: a small cap returns an empty answer
  that looks like success. Enforced by: check block 25.
- **26 No model ids.** Section 4. A Claude id is `claude-` followed by a
  digit or a model family name, so an element id such as `claude-access`
  passes. Unit tests next to the code (`*.test.ts`, `*.spec.ts`) are left
  out of blocks 25, 26, 27 and 29 (they mock the door's answer). The list of
  models a customer may pick comes from the door at run time, and an
  internal cost table is keyed by the door's answer: neither holds literal
  ids. Why: the platform chooses and changes models. Enforced by: check
  block 26.
- **27 Door calls.** Section 4. No literal door path in `src/` or `mcp/`
  outside the door client; a page, a layout or a GET-only route never
  imports a paying function (`complete`, `postDoor`, `generateImage`,
  `transcribe`, `embed`), by alias or relative path; `import type`,
  constants and helpers such as `llmAvailable` pass. An indirect call (a page
  calls a service that calls `complete()`) is covered by review (R23).
  Developer tools under `scripts/` are covered by review. Why: one client
  keeps the retry and refusal rules, and a page view never costs an AI
  call. Enforced by: check block 27.
- **28 No own login.** Section 2. A `register` segment under `oauth/` or
  `.well-known/` is OAuth client registration for agents (RFC 7591), not a
  person's sign-in, and passes. No session cookie of the Suite named by
  hand in `src/` (section 2; comments, unit tests and
  `src/lib/session-cookies.ts` pass). Why: the Suite is the only login, and
  a literal name makes a staging Lab read the production cookie. Enforced
  by: check block 28.
- **29 No request-derived addresses.** Section 2: `.nextUrl.origin`,
  `new URL(request.url).origin`, the `host` and `x-forwarded-*` headers
  (read from a headers object; a form field named `host` passes) and local
  address literals in `src/`, comments ignored; a configured or stored
  outside address passes. For a same-origin check compare the `Origin`
  header with `new URL(process.env.NEXT_PUBLIC_APP_URL).host`. Why: an address built from the request goes
  wherever the caller wants. Narrow exception: the plain `host` read in `src/lib/request-host.ts` (section 7c, check 35f). Enforced by: check block 29.
- **30 No staff mail, no own push.** Section 7b. Why: operations go to the
  reporting desk and notifications to the notify door, never to a mailbox
  from a Lab. Enforced by: check block 30 (block 33 holds the rest of the
  notification rules).
- **31 No local access code.** Section 3. `src/lib/access/registry.ts` and
  `src/lib/access/lab-principals.ts` exist and use the shared package. No file
  imports the old rule (`src/lib/access-rules.ts`, `src/lib/access-extra.ts`,
  `core/rules`, `core/share`, the old share blocks); each importing file is
  reported with its name, so a Lab in the middle of its move reads the block as
  its list of open files. No own definition of a name of the rule, old or new,
  as a function or an arrow; a variable of such a name fails when its value
  compares the owner, a role or the organisation. `...whereAccess(...)` fails,
  also through a variable: a spread puts the filter next to the query's own
  `OR`, and the later one wins. A status or capability flag (`const canEdit =
  post.status === "DRAFT"`), imports and calls pass. Why: copied access code was
  the source of most access bugs. Enforced by: check block 31.
- **32 Key areas and the function catalogue.** Section 5.3a: `src/lib/areas.ts`
  declares 1 to 15 areas with English and German titles, every manifest
  entry names one of them and every area has an entry, no area collides
  with an extra scope or a legacy name in the catalogue's `vocabulary`,
  `GET /api/v1/functions.json` serves the catalogue and
  `src/instrumentation.ts` starts the publisher. Entries spread into
  `FUNCTIONS` from constant objects are read too. A missing file or a spread
  the check cannot read fails, never skips (rule in `scripts/support/key-areas.mjs`). Why: the Suite's key
  screen shows only what the Lab publishes; a function without an area can
  never be granted on a Beyondles key. Enforced by: check block 32 and the
  parity test (`manifestProblems`, which also sees entries built by helper
  functions).
- **33 Notifications only through the notification door.** Section 9.7: the
  shared module `notifications`, the bell's route without settings routes,
  `notifications={{}}` on `AppShell`, the public path in the middleware
  (`"/api/platform-notifications/"`, with or without the trailing slash) and
  the type registration at start (or none of the type list, its test and
  the registration); no ntfy, `web-push`, service worker or push
  subscription, no own call of `/api/v1/notify`, no prisma model that looks
  like an own notification, inbox or push table, and no template example
  group in a real Lab (rule in `scripts/support/notifications.mjs`). Why:
  one bell and one settings page for every product; a Lab's own channel
  reaches people who switched it off. Enforced by: check block 33,
  `tests/unit/notification-types.test.ts` and
  `tests/unit/notifications.test.ts`.
- **34 No personal key in the Lab.** Section 5.4 (card #495): keys for a
  person's programs are created in the Beyondles Suite only. In `src/` and
  `scripts/`, every `create`, `createMany` or `upsert` on a key model (a
  Prisma model mapped to `api_keys` or `*_api_keys`, or named `...Key` with a
  `kind` field of an enum that has `WORKER`) sets the key's own
  `kind: "WORKER"` (or `ApiKeyKind.WORKER`); an `update` or `updateMany`
  sets no other kind; no such call names a personal kind (`USER`,
  `PERSON`); no raw `INSERT INTO api_keys` statement without `'WORKER'`; no screen offers a personal
  kind (`name="kind"` with a `value="user"` or `value="person"` option).
  Comments may name the rule (rule in `scripts/support/personal-keys.mjs`).
  Why: the schema's default kind is the personal `USER`, and a personal key
  made in a Lab bypasses the Suite's one key page and its areas.
  Enforced by: check block 34,
  `tests/unit/personal-keys-check.test.ts` (the rule) and
  `tests/unit/keys-only-in-suite.test.ts` (the template).
- **36 tsx entries name the scripts tsconfig and are load-tested.**
  Section 7, "TypeScript entries outside Next". 36a: a tsx call on a `.ts`,
  `.mts` or `.cts` file in package.json scripts, shell scripts under
  `scripts/` and `ops/`, Compose files, Dockerfiles or CI workflows names
  `--tsconfig scripts/tsconfig.json` before the file; comments, `tsx
  --version`, JavaScript files and `.tsx` file names are not calls. 36b:
  every tsx entry a Compose service's command starts (directly or through
  `npm run <script>`), and `scripts/run-job.ts`, is named in a test that uses
  `tests/support/tsx-entry-load.ts` (rule in
  `scripts/support/tsx-entries.mjs`). Why: without the tsconfig the
  `server-only` marker does not resolve and the process crashes at start,
  which no unit test sees. Enforced by: check block 36 and
  `tests/unit/tsx-entries.test.ts` (the rule and the template's own load test).
- **Icon block.** Section 7, "Own icons". The middleware lists
  `/icon.png`, `/apple-icon.png`, `/icon-maskable.png` and `/favicon.ico` as
  public, and `docker/Dockerfile` copies `public/` into the runtime image.
  Why: an icon behind the login or missing from the image is a broken image.
  Enforced by: the icon block. That the icons are the Lab's own (not the
  template's) is a template leftover: block 8.

### 10.2 Rules enforced by tests, CI jobs or the review

- **R1 A Lab works on its own** (section 1). Why: a Lab that needs an agent
  does nothing for an organisation without one. Enforced by: review (the
  test: an organisation without agents gets the result).
- **R2 No special logic per Lab** (section 1). Why: one logic is reviewed
  once. Enforced by: block 18 for the frame files, review for the rest.
- **R3 Beta until Beyondles releases the Lab** (section 1). Why: customers
  see that a Lab is new. Enforced by: manual (Suite, `/operator/labs`).
- **R4 "Beyondles HorAIzon" in full, never while hidden** (section 9.2).
  Why: the product can be hidden for an organisation. Enforced by: review.
- **R5 Only released products** (section 9.2). Why: a greyed-out product is
  an advert the customer did not ask for. Enforced by: review.
- **R6 Customer mail from the customer's address** (section 9.3). Why: the
  door decides the sender, the Lab only checks the format. Enforced by:
  `tests/unit/customer-mail.test.ts` and review.
- **R7 Subject erasure inside the Lab** (section 9.4). Why: the customer
  must be able to answer an erasure request. Enforced by: review;
  `src/lib/subject-erasure.ts` is mandatory (block 1).
- **R8 Knowledge the Lab writes is readable in the Lab** (section 9.5). Why:
  the customer must see what an AI feature knows. Enforced by: review.
- **R9 States and confirmations** (section 9.6). Why: a page without loading,
  error, empty and no-access states, or a delete without a question, loses
  people and data. Enforced by: review (`docs/BUILDING.md`, section 2).
- **R10 Identity is the Suite user id** (section 2). Why: e-mail addresses
  change and can be shared. Enforced by: review.
- **R11 A member row is not product access** (section 3). Why: the platform
  decides access per request. Enforced by: review.
- **R12 The access list filtered first** (section 3). Why: counts, search and
  related lists leak hidden rows. Enforced by: review and tests per object.
- **R13 Language rules in mails, documents, aria labels** (section 3a). Why:
  block 7b reads only the message files. Enforced by: review.
- **R14 `useCase` and `level` from the door's list** (section 4). Why: an
  invented name is refused or routed wrongly. Enforced by: review.
- **R15 Model output and outside text are data** (section 4). Why: they can
  carry markup and instructions from strangers. Enforced by: review.
- **R16 Re-embedding is a job** (section 4). Why: rebuilding vectors inside
  a request times out. Enforced by: review.
- **R17 Mail idempotency and body status** (section 4). Why: a repeated
  call must not send twice, and a 200 can carry a refusal. Enforced by:
  review.
- **R18 Jobs book to the customer** (section 4). Why: usage must land on the
  organisation it belongs to. Enforced by: review.
- **R19 No lost input on a package stop** (section 4.1). Why: a stop is a
  state, not a failure. Enforced by: review.
- **R20 Untrusted text never becomes knowledge** (section 4a). Why: a
  stranger could write into the organisation's knowledge. Enforced by:
  review.
- **R21 Recall never widens, narrowing follows** (section 4a). Why: The
  Brain must not show what the Lab hides. Enforced by: review.
- **R22 The actor is passed** (section 5.1). Why: a guessed actor writes the
  wrong audit line and checks the wrong rights. Enforced by: review.
- **R23 A read never writes** (section 5.1). Why: crawlers and prefetches
  call every `GET`. Enforced by: review.
- **R24 Input never names the actor** (section 5.1). Why: a body field can
  name anybody. Enforced by: review.
- **R25 Bad input answers 4xx, ambiguity is refused** (section 5.1). Why: a
  500 hides the caller's mistake and a guess stores wrong data. Enforced by:
  review.
- **R26 Long work is a job** (section 5.1). Why: the proxy and the agents
  cut long requests. Enforced by: review.
- **R27 One-shot work happens once** (section 5.1). Why: a retry or a double
  click must not send or charge twice. Enforced by: review.
- **R28 Declared state transitions** (section 5.1). Why: a status that moves
  backwards repeats work that was done. Enforced by: review.
- **R29 Lab-to-Lab payloads share one schema** (section 5.3). Why: two
  copies of a contract drift apart. Enforced by: tests in both Labs.
- **R30 MCP answers keep their shape** (section 5.3). Why: an agent cannot
  fix a call whose error does not name the field. Enforced by: review.
- **R31 No secrets in an export** (section 6). Why: an export leaves the
  Lab. Enforced by: review.
- **R32 No silent export limit** (section 6). Why: a cut export looks
  complete. Enforced by: review.
- **R33 Erasure batched, indexed, resumable** (section 6a). Why: one slow
  Lab blocks every organisation deletion. Enforced by:
  `tests/unit/platform-delete*.test.ts` and review.
- **R34 An empty value is not a value** (section 7a). Why: `Number("")` is
  `0`, and a switch read loosely turns itself on. Enforced by: review.
- **R35 Security is never a switch; transitional switches end** (section
  7a). Why: a switch that turns a guard off will be turned off. Enforced by:
  review.
- **R36 Queues survive bad rows** (section 7a). Why: one poison row blocks
  every row behind it. Enforced by: review.
- **R37 Jobs at real size** (section 7a). Why: a job that reads everything
  at once runs out of memory on a real customer. Enforced by: review.
- **R38 No customer content in logs** (section 7a). Why: logs are kept
  longer and read by more people than the data. Enforced by: review.
- **R39 Syncs delete too** (section 7a). Why: a mirror that only adds keeps
  data the source deleted. Enforced by: review.
- **R40 Limits are sized** (section 7a). Why: a limit nobody sized is hit on
  the first busy day. Enforced by: review.
- **R41 Retry before alarm, then all-clear** (section 7b). Why: alarms for
  blips and alarms that never clear train people to ignore them. Enforced
  by: review.
- **R42 Customer mail has a send window** (section 7b). Why: a late run
  must not mail customers at night. Enforced by: review.
- **R43 Mail links act only on POST** (section 9.3). Why: mail scanners open
  every link. Enforced by: review.
- **R44 Mail language** (section 9.3). Why: a mail in the wrong language is
  not read. Enforced by: review.
- **R45 No raw server sentence on a screen** (section 9.6). Why: it is
  English, technical, and can carry amounts. Enforced by: review.
- **R46 Dates in the organisation's time zone, ICU plurals** (section 9.6).
  Why: a date in the server's zone is a wrong date. Enforced by: review.
- **R47 Forms keep input, buttons show progress** (section 9.6). Why: lost
  input and double sends are the most common complaints. Enforced by:
  review.
- **R48 Consent on the server** (section 9.8). Why: only stored consent is
  evidence. Enforced by: review.
- **R49 No extra cookies** (section 9.8). Why: a non-essential cookie needs
  a banner. Enforced by: review.
- **R50 One function, three doors** (section 5.2). Why: a function an agent
  cannot reach does not exist for the agent. Enforced by:
  `tests/unit/parity.test.ts`.
- **R51 Every tenant table everywhere** (sections 6, 6a, 6b, 7a): export,
  deletion plan, person plan, retention registry. Why: a forgotten table
  keeps data after a deletion. Enforced by: the four coverage tests.
- **R52 Every variable reaches its container** (section 7a). Why: a
  variable the code reads but Compose does not pass is silently empty.
  Enforced by: `tests/unit/deployment-env.test.ts`.
- **R53 Every scheduled job is listed** (section 7b). Why: an unlisted job
  has no dead-man. Enforced by: `tests/unit/jobs.test.ts`.
- **R54 Tool names** (section 5.3). Why: names collide across Labs without
  the prefix. Enforced by: `tests/unit/tool-catalog.test.ts`.
- **R55 Generated docs are fresh** (section 5.2, 7a). Why: a stale list
  says something the code does not do. Enforced by: the tests behind
  `npm run docs:exclusions` and `npm run docs:retention`.
- **R56 CI jobs are required** (section 7). Why: a job that is not required
  can be red at merge. Enforced by: the CI jobs `Quality Gates · app` and
  `Migrations · postgres` as required checks (ruleset, set by Beyondles).
- **R57 Two organisations in every service test** (section 3). Why: a query
  that forgets the organisation shows one customer's data to another, and a
  test with one organisation cannot see it. Enforced by: the example test in
  `tests/db/doors.db.test.ts` for the template's object; for a
  Lab's own objects, review.
- **R58 Only a product admin mints keys** (section 5.4). Why: a key is a
  standing credential of the organisation; a second way to create one
  bypasses the admin check. Enforced by: review; that a Lab creates no
  personal key at all is block 34.
