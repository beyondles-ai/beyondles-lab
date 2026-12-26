# Adopting "headless by construction" in an existing Lab

Checked on: 2026-12-24

The template enforces since 06.10.2026 what it used to only state: every
function exists once, in a service, and is reachable through the screen,
`/api/v1` and an MCP tool, or carries a written exclusion (docs/FRAME.md
section 5). This is the order in which an existing Lab adopts it. Each step
is its own PR and leaves the Lab working; nothing changes for a caller until
step 7.

Prerequisite: the Lab already uses the shared access code
(`src/lib/platform-client/`, card #339). Without it, `src/lib/audit.ts` has no
protocol client to call.

## 1. Copy the new files (no behaviour change yet)

Since card #383 the door code is the shared module `doors` of
beyondles-shared. First declare it in `.beyondles-shared.json` as
`{ "name": "doors", "dest": "src/lib/doors" }`, run
`node <beyondles-shared checkout of the tag>/sync/sync.mjs --target <this Lab>`
and set the `beyondles-shared/check` step in `.github/workflows/ci.yml` to
the same version as the manifest (`check:frame` block 5e fails otherwise).
Take the template's `scripts/support/doors-pins.json` with the frame check;
block 5d compares the copy with the digests of the version the Lab declares,
and a Lab never edits that file. Several of the files below are then thin wrappers around that
copy (they keep the import paths); copy them as they are, together with
`src/lib/tool-door/host.ts` (the settings the shared code reads) and
`src/lib/tool-door/key-exchange.ts` (Beyondles keys sent as `x-api-key`).

Copy from the template unchanged:

| File                                                                        | What it is                                                      |
| --------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `src/lib/scopes.ts`                                                         | scope vocabulary; replace `LAB_SCOPES` with the Lab's own       |
| `src/lib/rate-limit.ts`                                                     | rate limit with a replaceable store                             |
| `src/lib/service-errors.ts`                                                 | `ServiceError` and the one error mapping                        |
| `src/lib/actor.ts`                                                          | the `Actor` and `uiActor` / `machineActor`                      |
| `src/lib/audit.ts`                                                          | `recordAudit`; set `defaultObjectType` to the Lab's main object |
| `src/lib/openapi.ts`                                                        | OpenAPI from the manifest                                       |
| `src/server/machine-door.ts`                                                | `openMachineDoor(request, functionId)`                          |
| `src/server/parity.ts`, `src/server/exclusions.ts`                          | the parity check and the exclusions rendering                   |
| `tests/support/parity-sources.ts`, `scripts/write-exclusions.ts`            | folder reader, docs writer                                      |
| `tests/unit/scopes.test.ts`, `rate-limit.test.ts`, `headless-units.test.ts` | unit tests of the above                                         |

Add `"docs:exclusions": "tsx scripts/write-exclusions.ts"` to `package.json`.

**Changed shared file:** `src/lib/tool-door/describe.ts` takes an optional
`scopes` per tool and returns `scopes` per tool. It is a re-export of the
shared `doors` module now; copy the wrapper unchanged. Its test expectation
in `tests/unit/tool-door.test.ts` gains `scopes`.

In `src/lib/api-errors.ts` add the codes `insufficient_scope` and
`worker_only`, and in `withErrorEnvelope` the line
`if (error instanceof ServiceError) return apiErrorResponse(toApiError(error));`.
In an existing German file keep writing German comments.

## 2. Write the manifest for the Lab AS IT IS

Create `src/server/functions.manifest.ts` (template shape) and list every
exported service function with its action or page, route and tool. Where a
door is missing today, build it in the same branch before the PR merges
(step 8 says how): "not built" and "backlog" are not reasons, and
`check:frame` block 10 fails an exclusion that says so. An exclusion is only
for a door that must not exist, with the real reason. Then copy
`tests/unit/parity.test.ts`, replace its fixture-independent expectations
(the route list) with the Lab's, and run it until it is green. Run
`npm run docs:exclusions` and commit `docs/EXCLUSIONS.md`; delete the
door lists from `docs/OFFEN.md`. From now on drift fails the build, and
every deliberate exclusion is visible in one generated file.

## 3. Scopes on keys, without breaking a single key

1. Add `scopes String[] @default(["read"])` to `ApiKey` and copy
   `prisma/migrations/0002_api_key_scopes/migration.sql` under the Lab's next
   number. It adds the column with `ARRAY['*']` (every existing key keeps full
   access) and then sets the default to `read` for new keys.
2. `api-auth.ts`: select `scopes`, return them on the key context, map tokens
   with `onBehalfScopes`, add `requireScope` (template diff of
   `src/lib/api-auth.ts`). Delete the Lab's own scope model, if it has one,
   after mapping its names onto `LAB_SCOPES`: a key
   that had the old "send" right gets the new extra scope in the same
   migration (`UPDATE api_keys SET scopes = ... WHERE ...`).
3. Settings: tick boxes for the scopes on create, scopes in the key list
   (template `src/app/(app)/settings/page.tsx`, messages `settings.scope*`).
   Owners narrow old `*` keys by creating a new key and revoking the old one.

## 4. Rate limit

Wire `enforceRateLimit` into `requireApiKey` as in the template (after the
key row is found, after the token is verified). Add the three variables to
`docker/docker-compose.yml` and `.env.example`. Delete the Lab's own limiter,
if it has one, once the template's covers the same paths; if the
Lab runs more than one replica, plug its shared store into
`setRateLimitStore`.

## 5. Move audit into the services, without changing a single audit row

Per function, in this order:

1. **Pin the current lines first.** Write a test that calls the action and the
   route and captures what reaches the protocol client (mock the Lab's
   `platform/protocol.ts`): action, objectType, objectId, objectTitle,
   details, and the actor form.
2. Change the service signature to take `actor: Actor` (keep the
   `AccessContext` reachable as `actor.access`) and build the actor in each
   door: `uiActor(ctx)` in actions and pages, `openMachineDoor(request, id)` in
   routes.
3. Move the `writePlatformAudit` / `writeBackgroundAudit` call into the
   service as `recordAudit(actor, { ...same fields })`: same action name, same
   object type, same details. Delete it from the action and the route. The
   title goes: the protocol never names a thing that has an access list.
4. Switch the pinned test to `__setAuditWriterForTests` and assert the same
   lines. The only allowed difference: a WORKER key (and a token without a
   person) used to write NO line and now writes a `system: true` line. That
   is an addition, no existing row changes.

Where the action and the route wrote different lines for the same function
(the audit found this in several Labs), decide which one is right, write it
down in the PR, and keep only that one.

## 6. One error mapping

Services throw `ServiceError` instead of returning `{ ok: false }` or
throwing `ApiError`. Routes need nothing more (`withErrorEnvelope` maps it);
actions use `actionErrorCode`; a directly wired tool uses `toToolResult`.

## 7. Whose a new thing is (the one step callers notice)

Replace `readMachineContainer`, `waehleBehaelter`, `chooseContainer` and
similar variants with `ownershipOfNew` from `src/lib/access/ownership.ts`. It
needs the access lists, so do this step together with `docs/ACCESS-LISTS.md`.
Behaviour change for programs: a create of a person's key lands private for
that person, wider only in the share dialog; `visibility` and `collectionId`
are no input any more (`400 invalid_request` when they say something else than
the thing already is). What a worker key creates stays for the whole
organisation where it always was (`companyWide: true`). Before switching, log
every machine create that names a container for one or two weeks and tell the
owners of the keys that show up; then switch.

## 7a. Areas and the function catalogue (card #495)

On beyondles-shared 1.16.0 or later:

1. Copy `src/lib/areas.ts` and declare the Lab's areas (customer words, EN
   and DE, one sentence each). An area `A` must not collide with an existing
   scope `A:read` / `A:write` (also a legacy name a service still checks).
2. Give every manifest entry its `area`, also entries built by helper
   functions, and narrow the Lab's `FunctionEntry` type so `area` is required.
3. Decide `dangerous` and `grantable` for every extra scope
   (`LAB_SCOPE_FLAGS`), copy `src/server/function-catalogue.ts` and put every
   legacy scope name the Lab still checks into `vocabulary`.
4. Switch every machine check of a function to the manifest entry:
   `requireScope(key, FUNCTIONS[id])` with `missingScopesFor`, and the
   describe route to `hasScopesFor` with the tool's entry. Hand-written
   extra checks outside the manifest stay as they are.
5. Copy `src/app/api/v1/functions.json/route.ts` (list it in
   `INFRASTRUCTURE_ROUTES`), `src/lib/platform/function-catalogue.ts` and the
   `startCataloguePublisher()` line in `src/instrumentation.ts`.
6. Add `manifestProblems(catalogueInput())` to the parity test.

## 8. Doors, tools, worker routes

- Every route calls `openMachineDoor(request, "<functionId>")` first; the
  parity test checks the id.
- Every tool declares `scopes` equal to its manifest entry.
- Every door missing in step 2 is built here, before that PR merges.
- Move cron-style triggers to `/api/v1/worker/<job>` with `trigger: "worker"`;
  point the scheduler at the new path, then delete the old one.
- MCP wiring: keep "tool calls `/api/v1`" (template default). Direct service
  calls from a tool are allowed if each tool uses `openMachineDoor` and
  `toToolResult` (docs/FRAME.md 5.7). AdvisorLab's "screen calls `/api/v1`"
  stays allowed.
- Add `src/app/api/v1/openapi.json/route.ts` and list it in
  `INFRASTRUCTURE_ROUTES`.
- Every route and the describe filter check scopes with the manifest entry
  (`missingScopesFor`), so an area scope works the same on both doors.

## 9. Check

`npm run typecheck && npm run lint && npm test && npm run build && npm run check:frame`.
The frame check now also requires the manifest, the machine door, the parity
test, `docs/EXCLUSIONS.md` and (block 32) the areas, an area on every
function, the catalogue route and the publisher. Run the newest check of the
template against the Lab as well
(`node <template>/scripts/check-frame.mjs --root <this Lab>`): the same
strictness applies to every Lab, without a waiver list (docs/FRAME.md,
section 10).
