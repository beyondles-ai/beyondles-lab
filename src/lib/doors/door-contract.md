# The door contract

Binding for every Beyondles product that opens a machine door: the Labs (from the template
`beyondles-lab`), Beyondles Suite, The Brain and Beyondles HorAIzon. Source of truth:
beyondles-shared `doors/src/door-contract.md` (card #383). Products carry this file as part of
their checked copy of the `doors` module; change it here, never in a copy.

## 1. Three doors per function

Every function of a product exists ONCE, in a service, and is reachable through three doors:

| Door | For | Address |
|---|---|---|
| Screen | people | the product's pages (server action, page, or a screen that calls the REST door) |
| REST | programs | the product's API (`/api/v1/...` in a Lab, Suite and Beyondles HorAIzon; `/api/...` in The Brain) |
| MCP | agents | `POST /api/mcp`, tool list with markers at `GET /api/mcp/describe` |

A door may be left out only with a written reason. Same function, same permission checks, same
audit line, whichever door is used.

**The manifest.** Each product keeps one functions manifest (`functions.manifest.ts`, typed with
`FunctionEntry` from `manifest.ts`). Key = the service export's name. Each entry names its
service, its scopes, its screen door (`action` or `page`), its REST door (method, path in OpenAPI
form, summary, schemas) and its MCP tool, or `{ excluded: "<reason>" }` per door. Whole service
files outside the rule (`FRAME_SERVICES`), screen mechanics (`SCREEN_HELPERS`) and REST routes that
are not functions (`INFRASTRUCTURE_ROUTES`) are listed with a reason.

**The parity test.** Every product runs `parityProblems(manifest, found)` in its unit tests, with
`found` from a reader (`readers/next-app-router.ts` for Next.js, `readers/express.ts` for Express).
The build fails when (i) a service export is missing from the manifest, (ii) an entry names an
action, page, route or tool that does not exist (or a route opens the door for another function,
or a tool declares other scopes or calls another route), (iii) a route, tool or action exists that
the manifest does not know, (iv) a door is missing without a reason.

**Access lists (card #453).** A product that has moved to access lists says for every function which
list decides and at which level (`access`), whether it costs money or acts outside (`effects`), and
whether only a person in a signed-in session may call it (`humanOnly`). Section 8 lists the checks.

**Generated, never hand-written.** `docs/EXCLUSIONS.md` (`renderExclusions`, staleness test with
`staleExclusions`), the OpenAPI document of the REST door (`buildOpenApi`, served next to the
REST door as `openapi.json`) and the function catalogue (`buildFunctionCatalogue`, section 7).
An operation of the OpenAPI document carries `x-effects` and `x-human-only` exactly as the manifest
states them. A missing one says nothing: never read it as "only reads".

**Areas (card #495).** Each product declares an ordered list of 1 to 15 AREAS in customer words
(`defineAreas` in `areas.ts`: `{ id, title: { en, de }, description? }`, id `^[a-z][a-z0-9_]{1,30}$`,
never `read` or `write`), and every manifest entry names its area (`area: "<id>"`; `service` stays
the code location). The parity test also runs `assertNoManifestProblems(...)` (`parity.ts`, the
checks of `manifestProblems` in `catalogue.ts`): the build fails for a function without an area or
with an unknown one, an area without a function, a bad id, a missing `en` or `de`, a required scope
that is not declared, and the **collision rule**: neither `<area>:read` nor `<area>:write` may be a
scope name the product already has (base, extra, fine or legacy). An extra like `contacts:delete`
next to an area `contacts` is fine.

## 2. One door call per handler

Every REST handler starts with the product's door call for its function id:
`openMachineDoor(request, "<functionId>")` (Express: `openMachineDoor(req, "<functionId>")`).
The id is a string literal, so the parity readers can pair handler and function. The door call
does, in this order and nothing else before it:

1. **Credential.** Exactly one of the two credentials below. Both at once: `400 ambiguous_credential`.
   None, unknown, revoked or invalid: `401` (one answer for all of them, so a guessed key learns
   nothing; a refused token also gets `WWW-Authenticate: Bearer error="invalid_token"`). A revoked
   Beyondles key stops working within the delay section 4 states, not at the same second.
2. **Release gate** (Labs only, keys only): the Lab answers a key only for organisations it is
   released for in the Suite (`tool-door/release-gate.ts`). `403 lab_not_released`, or
   `503 release_check_unavailable`. Core products have no release switch. A Beyondles key is a key
   here in every form: sent as `x-api-key` and exchanged by the door, or exchanged by the client
   and sent as a key token (`typ: beyondles-obo-key+jwt`, it carries `key`). A classic on-behalf
   token (another product calling) passes no release gate.
3. **Rate limit** (`rate-limit.ts`): per key (`key:<id>`) or per calling product and organisation
   (`cp:<product>:<org>`), per door, fixed one-minute windows. `429 rate_limited` with `Retry-After`.
   A Beyondles key counts as a key in every form, under `key:<the key claim>` with the key limits;
   `onBehalfRateSubject` (`tool-door/obo-door.ts`) gives the subject of a verified token. A
   classic token, a `via` token and a `thing` token count per `cp:<product>:<org>`, a `cap` token
   per capability (`cp:<product>:<org>:cap:<id>`), an `orgkey` token as its key.
4. **Scopes** (`scopes.ts`): the credential must carry EVERY scope of the function's manifest entry,
   checked with `missingScopesFor(granted, entry)`. One substitution and no other (card #495): for a
   function in area `A` (`entry.area`), a required `read` is also satisfied by the area scope
   `A:read`, a required `write` by `A:write`, and only when that verb is one of the product's BASE
   scopes (in Beyondles HorAIzon, base `read` and `tasks:write`, `write` is an extra, so
   `approvals:write` stands in for nothing; such a product calls its scope model's bound
   `SCOPES.missingScopesFor(granted, entry)` or passes its base as the third argument).
   `A:write` does not satisfy `read`; an area scope never
   satisfies an extra or fine scope (`mail:send`, `people:write`, `manage`); another area's scope
   does nothing; broad `read` / `write` and `*` behave as before. So an area scope is a narrower
   stand-in for a base scope, and no existing key gains or loses a right. `403 insufficient_scope`,
   naming the missing scopes. A worker-triggered function (`trigger: "worker"`) accepts only a
   WORKER key of the product: `403 worker_only`. Every place that checks a function's scopes for a
   machine caller (the REST door, the MCP `describe` availability, an MCP-side check) uses
   `missingScopesFor` / `hasScopesFor`, so the doors agree.
5. **Actor**: who acts and through which door, handed to the service. The service does the
   permission check, the write and the audit line, the same for every door.

`503` with code `not_configured` (or the product's existing `token_check_unavailable`) when the
product lacks what it needs to check a credential: no `ON_BEHALF_ISSUER`, no `PLATFORM_API_URL`,
the platform's keys cannot be fetched. Keys of the product keep working while tokens cannot be
checked.

## 3. The two credentials

**`x-api-key`**: a key. Either the product's own key (Lab keys, Brain keys: a transition for
existing customers) or a **Beyondles key**: created by a person in the Suite (Settings, Access),
owned by that person, never more rights than the person, limited at creation to scopes per product
and optionally to one organisation. New keys are Beyondles keys.

**`Authorization: Bearer <on-behalf token>`**: a token the platform signed (Ed25519, compact JWS,
at most 300 seconds) for audience = this product. Verified locally with the platform's public keys
(`on-behalf.ts`, `GET <PLATFORM_API_URL>/api/on-behalf/jwks`); nothing is asked at the platform per
request. Two types every door takes, told apart by the header `typ`, and four a door opts in to:

- **Classic token**, `typ: beyondles-obo+jwt`: another product calls. Claims `iss`, `aud`, `cp`
  (calling product), `org`, `sub` and `role` (the person, when there is one), `agt` (the agent),
  `jti`, `iat`, `exp`. It NEVER carries `scp` or `key`; a verifier refuses one that does.
- **Key token**, `typ: beyondles-obo-key+jwt` (since #383): the platform exchanged a Beyondles key
  for it. The classic claims plus, all REQUIRED: `sub` and `role` (the key's owner), `scp` (the
  key's scopes at THIS audience only: every entry starts with `<aud>:`; the platform never writes
  another product's scopes into it) and `key` (the key's id). No `agt`.
  The key acts as its owner without the administrator roles, exactly like an agent (`role` is
  `member`, and a door that asks for the live role takes the administrator away as well). A
  function for administrators answers it with the refusal an agent gets.

- **The four run types** (since #453, `on-behalf-run.ts`), each with its own `scp` (1 to 64 entries at
  this audience) and strict about unknown claims:
  - `beyondles-obo-via+jwt`: a person through an agent, or a capability he started by hand. Claims
    `sub`, `role`, `via` (`{ kind: "agent" | "capability", id }`), `scp`, `run`, `onw`.
  - `beyondles-obo-cap+jwt`: a capability running without a person. Claims `cap`, `owner`, `reach`
    (`person:<owner>`, `team:<id>` or `org`), `scp`, `run`, `onw`. Never a `sub`.
  - `beyondles-obo-thing+jwt`: a thing of the calling product that works by itself. Claim `thing`
    (`<cp>/<type>/<id>`), `scp`.
  - `beyondles-obo-orgkey+jwt`: a Beyondles key that outlives its creator. Claims `key`, `scp`.

  `onw: true` marks an onward token, one a called product asked for with its own caller's token; it
  cannot be passed on again.

**Passing a call on.** What a door took away from its caller must not come back at the next product.

- A chat or a run: `type: "onward"` with the token that came in.
- A person: the request of `createOnBehalfClient` names the person AND the origin of the call.
  `origin: "person"` for a signed-in session or a classic token; `origin: { keyId, scopes }` for a key
  token, a stored personal key or an OAuth sign-in. The client then asks for a key token, and the next
  product sees a member as well. `keyId` is a uuid; for an OAuth sign-in it belongs to the grant and not
  to the hourly token. `scopes` are words of the target.
- A request with a person and no origin is refused before it is sent (`BAD_REQUEST`), and a platform
  that does not know key requests yet answers `400`. Never ask for a classic token instead.
- Fill `origin` with `originOf(caller, scopes)` of platform-client. A job stores it.

**Which types a door takes** is the product's decision: `createOboDoor(host)` and
`verifyOnBehalfToken` take the two old types and answer the four with `401` (log reason
`unsupported`); `createOboDoor(host, { accept: "all" })` and `verifyOnBehalfTokenAny` take all six,
and their claims carry `typ`. A product switches to `"all"` together with the code that gives those
callers their view (`callerFromClaims` of platform-client), never earlier. `onBehalfBearer`
recognises all six in both cases, so a type the door does not take is refused and never tried as a
key of the product.

Why a type of its own for each: a verifier from before #383 ignores claims it does not know and gives a token that
names a person every scope. A scope-limited key read through the classic type would become a full
key at every product that has not synced. A verifier from before #383 refuses the key type as
`unsupported`, so a key token fails CLOSED there. The platform signs a key token only with the key
type, and only for audiences the key's scopes name.

**Scopes of a token** (`scopesFromClaims`, never anything else): a key token carries exactly the
entries of `scp` that start with its own `<aud>:`, never more and never another product's (a
product in the unprefixed transition form strips its own prefix, `stripProductPrefix`). So does a
token of the four run types; the fallback never applies to them. A classic
token gets the fallback rule: a token that names a person gets every scope of the product; a token
without a person (organisation or collection agent) gets read and write only. `onBehalfScopes`
alone answers NO scopes for a token that carries `scp`.

**Scope names**: `<product>:<verb>` or `<product>:<object>:<verb>`, lower case
(`brain:read`, `suite:members:write`, `horaizon:tasks:write`, `contentlab:write`). Area scopes are
`<product>:<area>:read` and `<product>:<area>:write` on a Beyondles key, `<area>:read` /
`<area>:write` inside a product in the unprefixed form; they exist only where the product's base
scopes contain `read` / `write`, and only as section 2.4 says. An `scp` entry
matches `^[a-z0-9_]{2,40}:[a-z0-9_:-]{1,60}$`; a token carries at most 64. A product declares its
vocabulary once (`defineScopes`) and its manifest and MCP catalogue use the same names. The Lab
template's unprefixed names (`read`, `write`, `notes:delete`) are the transition form.

## 4. A Beyondles key at a product door

A client that holds a Beyondles key exchanges it at the platform itself and calls with the token.
A client that cannot (an MCP client with a static header, a script) sends the key as `x-api-key`;
the product's door then:

1. sends nothing to the platform for a value that does not have the format of a Beyondles key
   (its prefix and length): `401` at once;
2. limits exchange attempts per client address BEFORE any platform call (a small fixed window,
   for example 30 per minute), so random keys cannot make the product flood the platform with its
   own service key: `429 rate_limited`;
3. computes the cache key = `sha256(<the key>)` (hex). The plain key is never stored or logged;
4. answers `401` at once for a cache key the platform refused in the last 60 seconds (a bounded
   negative cache, for example 10,000 entries);
5. uses a cached token for that cache key for at most 60 seconds after the exchange, and never
   later than 60 seconds before its `exp`;
6. otherwise calls `POST <PLATFORM_API_URL>/api/keys/exchange` with its own service key
   (`X-API-Key: <PLATFORM_API_KEY>`), the Beyondles key and its own product key as the audience,
   and caches the answer as in steps 4 and 5. Concurrent requests for the same cache key share one
   exchange;
7. verifies the token like any other on-behalf token (it is a key token) and continues with step 2
   of section 2: release gate and rate limit as a key (`key:<the key claim>`), the token's `scp`
   are the scopes. A refused exchange (revoked key, owner without access, scope the owner no
   longer has) is `401`; an unreachable platform is `503`.

A Beyondles key never works in a product its scopes do not name: the platform refuses the exchange.

**Revocation delay.** A revoked Beyondles key sent as `x-api-key` stops working at a product door
within 60 seconds (step 5). A client that exchanged the key itself holds a token for at most 300
seconds plus 30 seconds of clock tolerance, so the longest a revoked key keeps working anywhere is
330 seconds. The tool-call log line names the key (`key=<id>`, `tool-door/call-log.ts`), so the
calls a leaked key made can be listed.

## 5. The MCP door

`POST /api/mcp` takes the same credentials and runs the same order (credential, release gate, rate
limit) before any tool runs. Tools call the product's own REST door with exactly the credential
the request carried, so scopes, errors and audit of the route apply unchanged. Every tool carries
markers (`tool-door/markers.ts`: `access`, `idempotent`, `title` in German and English, optional
`capability`); `GET /api/mcp/describe` lists them with `scopes` and `available`
(`tool-door/describe.ts`). One log line per `tools/call`, never arguments or results
(`tool-door/call-log.ts`).

A refusal before the tools run is a JSON-RPC error with the HTTP status of the REST door:

| HTTP | JSON-RPC | Meaning |
|---|---|---|
| 400 | -32600 | invalid request, `ambiguous_credential` |
| 401 | -32001 | no or invalid credential |
| 403 | -32002 | `insufficient_scope`, `worker_only`, `lab_not_released`, no product access |
| 429 | -32029 | `rate_limited` (with `Retry-After`) |
| 503 | -32003 | credential cannot be checked right now, `not_configured` |
| other | -32603 | internal error |

## 6. OAuth access tokens (since 1.8.0)

A product that carries the `oauth-door` module (claude.ai and Claude Desktop as custom connectors)
accepts a third form of `Authorization: Bearer`: an OAuth ACCESS token its own OAuth door issued
after a person consented.

- **Telling it apart.** A Bearer that is NOT an on-behalf token (not a compact JWS) and has the
  product's access prefix (`<access>_<64 hex>`, e.g. `lla_` in LeadLab) is checked by
  `verifyBearer` of `oauth-door/bearer.ts`: found by its sha256, kind ACCESS (a REFRESH token is
  refused), not revoked, not expired; `lastUsedAt` is touched. A Bearer with neither form is `401`.
  `x-api-key` and a Bearer together stay `400 ambiguous_credential`.
- **Who it acts as.** The person of the grant (`userId`) in the organisation of the grant
  (`organisationId`), with the product's FULL scopes, exactly like a USER key of that person: the
  person's own rights are applied by the access context, the platform is asked about the person per
  request with the product's cache, and a person without access is `401`/`403` as for a key. Release
  gate and rate limit count it as a key (`key:<token id>`).
- **Discovery.** Every `401` of `/api/mcp` (and of `/api/v1` when the product offers the door there)
  carries `WWW-Authenticate: Bearer resource_metadata="<issuer>/.well-known/oauth-protected-resource"`
  (`unauthorizedResponse` / `wwwAuthenticate`), with `error="invalid_token"` when a token was
  presented. The issuer is the product's public URL, never the Host header.
- **Lifetimes.** ACCESS 1 hour, REFRESH 30 days with rotation; a replayed refresh token or a code
  redeemed twice revokes every token of that client for that person (the chain). The person can
  revoke in the product's settings; the token is dead at the next call.
- **The endpoints** (`/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource`,
  `/oauth/register`, `/oauth/authorize`, `/oauth/token`, `/oauth/revoke`) are infrastructure, not
  functions of the product: they appear in the manifest's infrastructure routes with a reason, not in
  the parity check. What the product must provide is in `oauth-door/HOST-CONTRACT.md`.

## 7. The function catalogue (since 1.16.0, card #495)

Every product describes its functions for the key screen of the Beyondles Suite, generated from
its manifest, its areas and its scope texts (`catalogue.ts`), never kept by hand anywhere else:

- `buildFunctionCatalogue({ product, name, functions, areas, baseScopes, scopes, vocabulary, toolTitles?, toolName? })`
  makes the document (version 1: product, name, base scopes, areas, the non-base scopes with
  `dangerous` and `grantable`, and every function with a REST door or a tool that needs a scope,
  with its area, title, required scopes, method and path, tool). Short scope names, no costs.
  `dangerous` is set by hand (default `false`) on scopes that delete, erase, send to the outside,
  cancel, publish, revoke, administer or spend credits; `grantable: false` keeps a scope off
  Beyondles keys altogether (owner decisions, worker-only or own-key-only scopes).
  Each function also carries `effects` (`cost` before `outward`, `[]` for none) and `humanOnly`
  (only a person in a signed-in session); a document from before them has neither, and absent
  there means unknown, not none.
  `vocabulary` is the scope model's `ALL_SCOPES` (plus legacy names still on keys): every name in
  it must be a base scope or listed in `scopes`, and the collision rule checks it too, so an extra
  that only a service checks (HR Lab `people:write`) still blocks the area `people`. No id, area id,
  scope name, tool name or product key may be a name of the JavaScript object prototype
  (`constructor`, `__proto__`; `isObjectPrototypeName`).
- `GET /api/v1/functions.json` serves it with the same exposure as `openapi.json` (no credential,
  `Cache-Control: public, max-age=300`; `functionCatalogueResponse`). The route is an
  infrastructure route of the manifest (`FUNCTION_CATALOGUE_INFRASTRUCTURE_ROUTE`).
- At process start and every 6 hours the product pushes it to
  `PUT <PLATFORM_API_URL>/api/registry/self/functions` with its service key as `X-API-Key`
  (`startFunctionCataloguePublisher`): nothing without a URL or a key (local, CI, build), never
  during `next build` (the publisher itself returns at `NEXT_PHASE=phase-production-build`),
  never blocking or crashing the start, one log line without secrets per failure, retries after
  1, 5 and 30 minutes. An address that is not http(s) logs one line and publishes nothing. The
  push never follows a redirect (a 3xx is a refusal), so the key reaches no other host.
- `parseFunctionCatalogue` is the strict reader (unknown fields dropped; `effects` and `humanOnly`
  optional, refused when malformed; at most 600 functions,
  15 areas, 64 scopes, 300 characters per text, 1 MB; output sorted like the builder's: areas as
  declared, scopes by name, functions by area position then id). The platform validates every push
  with its port of it; `tests/fixtures/function-catalogue.v1.json` is the shared example both sides
  accept, and `tests/fixtures/function-catalogue.v1.invalid.json` lists one document per rule that
  both sides must refuse.

The platform derives from the stored catalogue which names a Beyondles key may carry for the
product: `<product>:<area>:read` only when `read` is in the catalogue's `baseScopes`, and
`<product>:<area>:write` only when `write` is; keys already stored are never re-validated or
changed. **Release gate for every product release that declares areas:** before it, a read-only
query on the platform's active keys must show that no stored key already carries
`<product>:<area>:read` or `<product>:<area>:write` for one of the new area ids (the platform used
to accept such Lab names by their shape, and they granted nothing until now). Any hit: rename the
area, or the owner decides per key. The result belongs in the release PR.

## 8. Access lists: the field `access` and the build checks (card #453)

For products that have moved to access lists. The checks are in `access-checks.ts`; a product runs
them in its unit tests, and each returns readable lines (empty = holds). They read the manifest and
the source text. They find a forgotten check; that a check is the right one is proven by the leak
kit (`access-kit`), which calls every function as every kind of caller.

| Check | Function | Fails when |
|---|---|---|
| access 1 | `parityProblems(manifest, found, { requireAccess: true, registryTypes })` | a function has no `access`, or one of a wrong shape, or one its doors do not keep (`present` without `humanOnly`, a credential with a screen door) |
| access 2 | the same | `effects` is not empty and level `see` is enough |
| access 3 | `accessRouteProblems` with `readAccessRoutes` or the Express reader | a handler belongs to no function and is not in `src/server/access-exclusions.ts` |
| access 4 | as 1 | a type is not in the registry, or a registry type has no function with level `see` (a public one does not count: its own people must see it too). Things made from several things that are no registry type are named in `derivedTypes`, with the same names as in `derived` of the leak suite. A name in both lists, one without a function with level `see`, and the level `own` or the kinds `company-thing` and `public` on such a name are problems |
| access 5 | as 1 | a purge, transfer, share or request decision is not `humanOnly` |
| access 6 | `accessEffectProblems` | a function reaches the AI door, the mail sender, the connections door or the notification door without `cost` or `outward` |
| access 7 | as 1 | a writing function asks for reading scopes only, or for none |
| access 8 | `principalsModeProblems` | `principalsOf` without a written `mode`, or `"session"` outside the session helper |
| guard write | `accessWriteProblems` | `accessKeys`, `managedBy`, `deletedAt`, `access_entries` or `access_blocked` are written outside the shared folder and the migration script |
| guard spread | `whereAccessSpreadProblems` | `whereAccess(…)` is spread into an object |
| guard unfiltered | `unfilteredAccessProblems` | a query on a registry table has no `whereAccess`, `sqlAccess` or earlier `levelOf` (`levelOfDerived` for a thing made from several sources), and is not in `src/server/access-unfiltered.ts` |

**A list inside a thing** (the sections of a note, `GET /notes/{noteId}/sections`) says in `inside`
which thing it is asked about: `{ kind: "list", type: "note_section", level: "see", inside: { type:
"note", level: "see", idParam: "noteId" } }`. Who has no level on that thing gets the answer of an
unknown id, not an empty list.

**A step on top of the level** (`and`, on `thing`, `company-thing`, `list` and `create`): the level and
the step both have to hold. `{ kind: "thing", type: "post", level: "change", idParam: "postId", and:
{ needs: "publish-right", present: true } }`. The steps are `owner-or-product-admin`, `product-admin`,
`publish-right` and `lab-group` (with its name in `group`). `owner-or-product-admin` needs a thing, so
a `list` or `create` can only carry it together with `inside`. The publish right belongs to a person at
the screen: no chat, key or token has it. `present: true` needs `humanOnly`. A step is no right: the
service of the product asks for it, the leak suite proves that it does.

**A parameter that raises the level** (`raise`, only on `thing`): `{ kind: "thing", type:
"conversation", level: "use", idParam: "id", raise: [{ param: "format", equals: "csv", level: "change" }] }`.
It has to be above the base level. Whether the function counts as writing is decided by the base level,
so an export stays a read.

**The one thing of a company** (its profile, its settings, no id in the address): `{ kind:
"company-thing", type: "company_profile", level: "see" }`. With level `own` it is `humanOnly`, as for
every thing. With level `see` it is the function check 4 asks for.

**A credential of the organisation, no thing:** `{ kind: "credential", reason: "the site of the
company sends its events" }`. Only the scope word decides, so there has to be one. It is no person: no
`humanOnly`, no screen door. No answer of such a function may name a thing that has a list.

**The platform operator:** `{ kind: "role", needs: "platform-operator" }` is an admin of this product,
at the screen, in the organisation that runs the platform. Set `humanOnly` with it.

**A product without any type** says so in the guard: `unfilteredAccessProblems({ …, tables: [],
noTables: "nothing in this Lab belongs to a person" })`. With a table in the registry the line is refused.

**How check 5 recognises a function.** Every function with level `own` counts: what only the owner may
do is exactly the list of actions reserved for people. At any other level its words decide (id, REST
path without parameters, tool name): `purge`, `erase`, `delete … permanently`, `empty … trash`;
`transfer`, `handover`, `set … owner`; `share`, `unshare`, `update … access`; `decide`, `approve`,
`decline`, `grant`, `reject` and the like together with `request`. Functions that only read are left
out. What is caught by mistake, and a scheduled purge no person clicks, is listed in
`humanOnlyExempt` with a reason. The other actions reserved for people (publishing as a human, giving
or ending a consent, pausing everything) have no reliable word: mark them by hand.

**What counts as writing** (check 7 and the scope test): `create`, level `change` or `own`, an effect,
`humanOnly`, PUT, PATCH, DELETE, and a POST unless it is a list, needs only `see`, or its name begins
with `search`, `list`, `count`, `find` or `preview`. A level never replaces a scope word:
`expect(writingFunctionsOpenTo(FUNCTIONS, ["read"])).toEqual([])` belongs in every product's tests.

**Exceptions** are lists `{ name: "reason" }` with at least 10 characters per reason. A line nothing
needs any more fails the build. Keys: a function id (5, 6, 7), `"POST /api/x"` or `"/api/x"` (3),
`"<file>#<function at the top of the file>"` (guard unfiltered). An exception for a function that
registers many handlers covers all of them, so keep such handlers in functions of their own.

**What the source checks cannot see:** a table or model name put together at run time, a relation
loaded through `include`, an outward door handed in as an argument (check 6), a filter built in another file (they report that one: write
`whereAccess` where the query is), and code outside the scanned folders. A product whose shared
copies do not lie in `src/lib/platform-client`, `src/lib/doors` and `src/components/share` names its
folders in `sharedDirs`.

## 9. What stays in the product

The door call itself (`openMachineDoor`), the key store of a product that still has its own keys,
the actor, the access context from the platform, the error envelope and the HTTP framework glue.
The `doors` module gives the shared parts: manifest types, parity check and readers, OpenAPI,
exclusions, scopes (with the area substitution), areas, the function catalogue (builder, checks,
parser, publisher), rate limiter, on-behalf verification and client, tool markers, describe, call
log, the on-behalf part of the door and the Lab release gate. The product keeps its area list, its
scope texts, the two wiring points of section 7 (the route and the start-up call), its access
registry and the exception lists of section 8.
