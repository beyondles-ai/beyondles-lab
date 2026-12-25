# beyondles-lab — the template for a Beyondles Lab

> **ExampleLab does nothing yet. Replace this sentence with what YOUR Lab does, and for whom.**

A Lab is a standalone tool under `<name>.beyondles.ai`: used internally,
offered to customers, and attached to Beyondles HorAIzon as a tool. This
repository is the **frame** every Lab shares — sign-in through the Suite,
the three-level access model, the platform door for AI and mail, the tenant
export, the API and MCP doors, two languages, Docker, CI and deploy scripts.
The product itself is yours. `docs/FRAME.md` lists what the frame guarantees.

## Start a new Lab (5 minutes)

**Outside Beyondles** (customer, partner): use **Use this template** on GitHub
in your own account, then read `docs/BUILDING.md` — it takes you from the
first commit to the submission in the Beyondles Suite. `CLAUDE.md` tells
your AI coding agent what to build and what to leave alone.

**Inside Beyondles:**

```bash
gh repo create beyondles-ai/<name> --private --template beyondles-ai/beyondles-lab --clone
cd <name>
npm run rename -- <name> "<Display Name>"     # e.g. bookinglab "BookingLab"
npm ci
npm run check:frame && npm test
```

`<name>` is one word, lower-case, ending in `lab`. Then follow
`/lab-pipeline neu <name>` for branches, rulesets, Suite row, platform keys,
host, tunnel, DNS and the Suite tile — the template covers phase 2 and 3 of
that pipeline, the host side stays with the pipeline.

## Run locally

```bash
cp .env.example .env            # fill DATABASE_URL, POSTGRES_PASSWORD
# local development without a Suite:
#   JWT_SECRET=<any string>  ALLOW_LOCAL_JWT=true  (in .env)
npm run db:migrate              # needs a local Postgres
npm run dev                     # http://localhost:3390
node scripts/dev-login.mjs      # prints a cookie line for the browser console
```

Local mode needs `JWT_SECRET` + `ALLOW_LOCAL_JWT=true` (otherwise there is
no way to sign in and the middleware answers 503). In local mode, and only
while `PLATFORM_API_URL/KEY` are NOT set, the gate is open, every signed-in
person is a user and owners are product admins. As soon as the platform
door is configured, the platform decides — also locally. Never on a
server — see `src/lib/jwt-guard.ts`.

## What is where

| Path | Purpose |
|---|---|
| `src/lib/lab.ts` | the Lab's name — the single place |
| `src/lib/auth.ts`, `src/middleware.ts` | sign-in through the Suite |
| `src/lib/platform-access.ts` | level 1: release switch (Suite) |
| `src/lib/platform/access.ts` | level 2: product access, teams and roles (platform) |
| `src/lib/access/` | level 3: the access list of every thing. `registry.ts` (which things carry a list), `lab-principals.ts` (groups only this Lab knows), `labels.ts` and `hooks.ts` are the Lab's; the rest is frame (docs/FRAME.md section 3) |
| `docs/ACCESS-LISTS.md` | how a Lab with the old columns moves to the access lists |
| `docs/ACCESS-PERFORMANCE.md` | how fast the access lists are, measured, and how to measure again |
| `src/lib/platform/llm.ts`, `mail.ts` | AI and mail through the platform door (`aiRefusalCode` for the package stop, docs/FRAME.md 4.1; `aiBusyCode` for a busy door, 4.2) |
| `src/lib/platform/customer-mail.ts` | optional: mail to the customer's own customers from their own sender address, never `strictFrom` (docs/FRAME.md 9.3) |
| `src/lib/subject-erasure.ts` | optional: who may erase a data subject's records, and the counts-only audit line (docs/FRAME.md 9.4) |
| `src/app/api/platform/export/route.ts` | tenant export for the platform |
| `src/app/api/platform/organisation/route.ts` | tenant deletion for the platform (own key `PLATFORM_DELETE_KEY`) |
| `src/app/api/platform/member/route.ts` | person deletion for the platform (same key; plan in `platform-delete-member.ts`) |
| `src/app/api/v1/…`, `src/lib/api-auth.ts` | HTTP door (`x-api-key` or on-behalf token, release gate) |
| `src/app/api/mcp/route.ts`, `src/app/api/mcp/describe/route.ts`, `src/lib/mcp/` | MCP door for agents and its description |
| `src/lib/tool-door/`, `src/lib/platform/on-behalf.ts` | Shared tool-door files (copied verbatim into every Lab) |
| `src/app/api/platform/reassign-owner/route.ts` | Hand-over when a person leaves, until the platform has the Lab on access lists (own key `PLATFORM_REASSIGN_KEY`, never the export key) |
| `src/app/api/platform/offboarding/[...path]/route.ts` | the steps of a departure from then on: list and lock, hand over, give back (same key) |
| `src/app/(app)/notes` + `src/server/…` | the worked example of a tenant object: list, read, create, change, share, trash, sections inside a note, a public page, and a worker job |
| `src/server/functions.manifest.ts` | every function and its three doors (or the reason one is left out) |
| `src/server/machine-door.ts`, `src/lib/actor.ts` | the door for one function, and who acts through which door |
| `src/lib/audit.ts`, `src/lib/service-errors.ts` | the audit line (written by services) and the one error mapping |
| `src/lib/scopes.ts`, `src/lib/rate-limit.ts` | key scopes and the rate limit of the machine doors |
| `src/app/api/v1/openapi.json/route.ts`, `src/lib/openapi.ts` | the OpenAPI document of `/api/v1`, generated from the manifest |
| `src/lib/areas.ts`, `src/server/function-catalogue.ts`, `src/app/api/v1/functions.json/route.ts`, `src/lib/platform/function-catalogue.ts` | the Lab's areas and its function catalogue for the Suite's key screen (card #495): served at `/api/v1/functions.json` and pushed to the platform at start |
| `docs/EXCLUSIONS.md`, `docs/HEADLESS-MIGRATION.md` | the generated exclusions list; how an existing Lab adopts the headless pieces |
| `src/components/share/`, `.beyondles-shared.json` | the share blocks (picker, badge, people picker, dialog): **generated from `beyondles-ai/beyondles-shared`, never edited here** |
| `src/lib/platform-client/` | the access client, the access lists and their one rule behind `src/lib/access/`, `platform-access.ts`, `platform/access.ts`, `rbac.ts` and `api-auth.ts`: **generated from `beyondles-ai/beyondles-shared`, never edited here** |
| `src/lib/doors/` | the door code of the three doors (door contract, manifest types, parity check and reader, OpenAPI, exclusions, scopes, rate limit, on-behalf verifier, token door, release gate, tool markers, describe, call log) behind the thin wrappers in `src/lib/scopes.ts`, `rate-limit.ts`, `openapi.ts`, `platform/on-behalf.ts`, `tool-door/` and `src/server/parity.ts`, `exclusions.ts`: **generated from `beyondles-ai/beyondles-shared` (module `doors`), never edited here** |
| `src/lib/notifications/`, `src/app/api/platform-notifications/`, `src/lib/notification-types.ts` | notifications for signed-in members: the shared `notify()` and type registry (**generated from `beyondles-ai/beyondles-shared`, module `notifications`, never edited here**), the same-origin route of the shell's bell, and YOUR list of notification types (`docs/FRAME.md`, 9.7) |
| `src/components/ui/share-primitives/` | the four small components the share blocks draw with (in the Beyondles look) |
| `src/components/app-shell/` | the shared Beyondles frame for every page behind the login (sidebar, topbar, person menu, footer, no-access page, states, page blocks): **generated from `beyondles-ai/beyondles-shared` (module `app-shell`), never edited here** |
| `src/app/(app)/layout.tsx`, `src/lib/frame.ts`, `src/lib/suite-url.ts`, `src/lib/lab-nav.tsx` | the signed-in layout that renders the frame, the Suite links, language and session hint it gets from the server, and the sidebar entries |
| `src/app/(app)/error.tsx`, `not-found.tsx`, `src/app/error.tsx`, `src/app/not-found.tsx` | the error and not-found states of the signed-in area, and the not-found state for an unknown address |
| `src/app/kein-zugriff/` | the no-access page (shared `NoAccess`), outside the signed-in layout on purpose |
| `src/app/globals.css`, `src/components/ui/form-classes.ts` | the Beyondles colours, fonts and radii for Tailwind, and the form field styles |
| `docker/`, `ops/deploy/` | container stack and host scripts |
| `scripts/check-frame.mjs` | the repo half of `/lab-pipeline check`, runs in CI; one status line per block (ok, FAIL or skipped); `--root <lab>` checks another Lab with this version of the check, `--json` prints the result for machines, `--release` adds the release-only rules; `--profile core --root <product>` checks a core product (The Brain, Beyondles HorAIzon, Beyondles Suite) against its `doors.config.json` (rules in `scripts/support/core-profile.mjs`) |
| `docs/FRAME.md` | what the frame guarantees; section 10 is the rule book (every rule, its reason, what enforces it) |
| `docs/SUBMISSION.md` | how a Lab gets into the ecosystem (concept) |
| `docs/OFFEN.md` | what is deliberately not finished |

## Rules that the checks enforce

- No provider or mail key, no provider SDK. AI and mail go through the door.
- Every tenant table (with `organisationId`) appears in the export (test fails otherwise).
- Every table has a decision in the deletion plan: delete, anonymise, retain with a reason, or global with a reason (test fails otherwise).
  Child tables without that column are the reviewer's job.
- Every variable the code reads is passed by Compose and explained in `.env.example`.
- `src/components/share/` and the `share` part of `messages/*.json` are generated from `beyondles-ai/beyondles-shared` and never edited locally: the CI step "Shared code is unchanged" fails on any difference. To change them, change the shared repo, tag a version, and run its `sync/sync.mjs --target <this repo>` from a checkout of that tag (what a Lab must provide: `share-ui/HOST-CONTRACT.md` there).
- `messages/de.json` and `messages/en.json` carry the same keys.
- **Closed-pages design:** the signed-in layout renders the shared frame `AppShell` from `src/components/app-shell/` (generated from `beyondles-ai/beyondles-shared`, never edited here), `/kein-zugriff` renders `NoAccess`. Light only (no `dark:` classes, no `prefers-color-scheme`, no `next-themes`), colours only from the Beyondles names in `src/app/globals.css` (no `zinc-`/`slate-`/... classes, no raw hex, no `bg-[#...]`), no own "Back to Suite" link (the frame has it), no language switch (the Suite sets `NEXT_LOCALE`). `npm run check:frame` block 13 fails otherwise (docs/FRAME.md section 3a).
- `JWT_SECRET` never on a server; a production process refuses to start with it (unless `ALLOW_LOCAL_JWT=true`, the E2E exception, which is logged loudly).
- **Headless by construction:** every function exists once in a service and is reachable through the screen, `/api/v1` and an MCP tool, or carries a written exclusion. `src/server/functions.manifest.ts` lists them; `tests/unit/parity.test.ts` fails the build when a service export, route, tool or action is missing from it or it points at something that does not exist, and when `docs/EXCLUSIONS.md` (generated, `npm run docs:exclusions`) is stale. Audit and the question whose a new thing is are answered in the service, never in a door (docs/FRAME.md section 5).
- Every `/api/v1` handler opens its door with `openMachineDoor(request, "<functionId>")`: credential, rate limit, the function's scopes, the worker-only rule.
- **What the customer sees (docs/FRAME.md section 9):** no usage figure in the Lab (usage is shown only in the Suite), never cost, euro or tokens; only released products; mail in the customer's name without `strictFrom`; erasure of a data subject's records inside the Lab; read access to knowledge the Lab writes into The Brain; formal German, no dashes or arrows in texts, every page with loading, error, empty and no-access states. `npm run check:frame` block 15 fails on cost names, euro amounts, token counts, dashes, arrows and any use of the Suite usage endpoint; the checklist in `docs/BUILDING.md` covers the rest.
- **One strictness for every Lab:** every block of `npm run check:frame` fails, the cosmetic ones too, and there is no waiver list (the one closed exception: migrations already applied with a shared number, listed in `prisma/migration-baseline.json`). Frame files change only by taking the template's version (block 18 checks a subset byte for byte). The full list with reasons: `docs/FRAME.md`, section 10.

## Where it runs

The Beyondles Labs host, Docker Compose, one project per environment
(`/opt/<name>/staging`, `/opt/<name>/production`), ports only on
`127.0.0.1`, public only through the Cloudflare tunnel under
`<name>.beyondles.ai` and `<name>-staging.beyondles.ai`. Staging deploys
`develop`, production deploys `main`: a merge to `main` is a production
deploy. Operating description: `beyondles-ci/docs/SIDE-PROJECTS.md`.

## Licence

The template is free to use for building Labs for the Beyondles ecosystem, under the
Beyondles Lab Template License (`LICENSE`). What you add yourself is yours. When you
submit a Lab, the [Lab Submission Terms](https://beyondles.ai/lab-einreichung) apply:
you grant Beyondles rights of use in your contribution. Read them before you submit.
