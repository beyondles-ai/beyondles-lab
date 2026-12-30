# How a Lab moves to the access lists

Checked on: 2026-12-28

For a Lab that still decides with `visibility`, `ownerUserId` and
`collectionId`. A Lab built from this template today starts with the lists and
needs only `docs/FRAME.md`, section 3.

The template made this move first. Its commits carry `(#453)` and are named
below by their subject, so that `git log --grep "#453"` shows each step as real
code.

## What changes for people

- Every thing has one owner, or the managers of a place, and a list: a person,
  a team, the whole organisation or everybody with the link, each with see, use
  or change.
- The share dialog is the only place where a list changes.
- Deleting moves to the trash, 30 days.
- Nothing becomes wider by the move. Whoever loses or gains something stands
  in the list of accepted differences (`tests/access-kit/accepted-differences.json`),
  with a reason and who decided it.

## The order of the commits

Two releases. **Release 1** is the old behaviour on the new tables and is safe
to run alone for weeks. **Release 2** switches the code to the lists. Between
them the data is moved. Do not mix a step of release 2 into release 1.

**One release is enough** where no organisation has a row of the old way.
`npm run access:kit -- nothing-to-move --all` proves it: it counts every listed
table with its trash, and the `oldTables` of `config.ts`. Run it once before you
decide and again when the writes are closed. Only the second run is the proof,
because somebody can make a row in between. One row, and it is two releases.

### Release 1: the old rule on the new schema

1. **Sync the shared package** (1.19.0 or later) with the modules `share`,
   `platform-client` and `access-kit`. Generated files only, nothing by hand.
   _chore: sync beyondles-shared 1.19.0 with the access lists and the access kit_
2. **The guard that closes writes.** `src/lib/access/maintenance.ts`, the
   error code `maintenance` (503), and `assertWritesOpen(organisationId)` as
   the first line of every function that writes, jobs included. Without it a
   write during the final run is lost or opens something.
   Then fill `src/server/pause-open-doors.ts`. `PAUSE_OPEN_DOORS` knows two
   reasons: `outsider-says-no` and `cannot-be-repeated`. Each line says under
   `replay` how its writes are made again after a restore of the backup, and the
   restore replays every line. A function with `access: own` or `humanOnly` can
   never stand there. `PAUSE_SAVES_NOTHING` is for functions that only cost
   something, `PAUSE_NO_OWN_GUARD` for handlers no outsider reaches. The check
   reads text: one question anywhere on the way is enough for it, also one that
   comes after the write or is not obeyed. It proves no order. So
   copy `tests/db/pause.db.test.ts` too and add a call for each of your writing
   functions: it closes the writes, wants `maintenance` and compares every row.
   Keep its first test, which compares the calls with the manifest, or a new
   function has no proof and nobody hears of it. A route outside of the manifest,
   something sent outside (it is no row) and a run during which the writes close
   need a test of their own
   (`tests/unit/pause-access-routes.test.ts`, `tests/unit/pause-during-runs.test.ts`).
   A writing function without a list counts as well: the template
   refuses to make or revoke a worker key in the pause.
   _feat: add the maintenance guard for the move to the access lists_
3. **The tables and fields.** Copy the migration `access_lists` of the template
   with the names of your own tables. It only adds. The owner column becomes
   nullable, because a thing of a place has no person as its owner. Old columns
   stay. Take `consents_nobody_asked` with it: the row that says nobody had to
   be asked. A Lab that has the tables already adds it alone, and it runs before
   the shared code that writes such rows; it may be applied again.
   `stamp_sections_that_left` is for a Lab whose contained things ran on the
   lists before the shared package stamped a thing that leaves its container. On
   every other Lab it finds nothing. Each gets the Lab's own next number and
   keeps its words (docs/FRAME.md, section 7, "Migrations of the template").
   _feat: add the tables and fields of the access lists_
4. **Export, deletion, retention, hand-over** know the new tables, and the old
   code reads, lists, exports and deletes a row whose owner is `NULL`. Access
   fields never leave the Lab in an answer; the export carries the entries, not
   the derived keys.
   _feat: carry the access lists through export, deletion and retention_ and
   _feat: delete a person from the lists through the shared package_

If release 1 goes to `main` alone, `release-1/README.md` has the frame list for
that cut.

Release 1 ends here. Block 31 is red in the new frame check: it lists every
file that still imports the old rule. That list is the plan for release 2.

### Release 2: the code asks the lists

5. **Name the things and the callers.** `src/lib/access/registry.ts` (every
   type with table, link, parent, who may stand on the list),
   `lab-principals.ts` (roles this Lab keeps in its own tables), and
   `actor.caller` for every door: screen, personal key, worker key, the tokens
   of the other products. One test per kind of caller.
   _feat: name the caller of every door for the access lists_
6. **A guard against writing past the package.** The test that finds every
   write to an access field or table outside the shared package.
   _test: refuse writes to the access lists outside the shared package_
7. **The services.** One object after the other: `requireThing` for one thing,
   `whereAccess` inside `AND: [...]` for lists, searches, counts and exports,
   `ownershipOfNew` and `writeThing` for a new one, the trash instead of a
   delete. `/api/access/[...path]` and the routes for the platform
   (`/api/platform/access`, `/api/platform/offboarding`) come with it.
8. **The screens.** Badge in the list, share button on the page, trash, the
   locked page. The fields for visibility and team disappear from every form.
   _feat: show the notes screens by access list, with sections, trash and a
   locked page_, and for a Lab with public pages _feat: public page of a note
   without a sign-in_
9. **The old rule goes out of the code.** Block 31 is green when no file
   imports it.
   _feat: hold every file to the access lists in block 31 of the frame check_
10. **The leak suite** (`npm run test:leak`, `tests/leak`) runs every function
    against every kind of caller and every state of a thing. It is the proof of
    the move; do not switch without it. It needs a migrated Postgres whose name
    contains `_h1` in `TEST_DATABASE_URL` and refuses any other. A list inside
    one thing (the sections of a note) names that thing in the manifest:
    `access: { kind: "list", type, level, inside }`. A job of the worker key is
    asked as well, so `params` in `tests/leak/world.ts` asks for its dry run.
    **Every scope the key form offers is on a key of the suite**, also one that no
    function names: a door of your own may open for it. `tests/leak/key-form.ts`
    lists them (`KEY_SCOPES`), and every call of the suite hands the list over as
    `keyScopes` (`tests/unit/key-scopes.test.ts` is red without it). The kit
    widens keys only and reads the scopes of a token from the manifest, so
    `withKeyForm` in `tests/leak/world.ts` does the same for the tokens.
    **A Lab with the route `consents/register`** also copies
    `tests/leak/register-door.test.ts`, which runs `defineRegisterDoorCheck` of
    the kit: point `type` and `world.create` at a type with its own list and
    build `personToken` of the service with `getTokenAccess(claims)`
    (`src/server/access/service.ts`), so a classic token of another product is
    reduced like at every other door.

## The mapping

Written down in the Lab's own `migration-map.ts`, one comparison test per
exception. The general rule:

| Today                                                                    | On the list                                                               |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| private                                                                  | the owner, no entry                                                       |
| a team                                                                   | the owner, the team with change                                           |
| the whole organisation                                                   | the owner, the organisation with change                                   |
| a single share: view, use, edit                                          | that person with see, use, change                                         |
| the owner is no person (empty, `system`, a key), for a team or everybody | the managers of the team, or the product admins of the Lab                |
| the owner is no person, private                                          | nobody: the row stays invisible and stands in the report                  |
| public today                                                             | everybody with the link: see for a page to read, use for one to work with |
| a thing inside another one, same circle                                  | follows its parent, no own list                                           |
| a thing inside another one, other circle or owner                        | its own owner and list                                                    |

For everything the Lab decides itself: a person gets the lowest level with
which they keep what they can do today, and never more.

## Moving the data

Per organisation, with the access kit (`npm run access:kit -- <command>`).
Every command takes `--org <organisation id>`. The map and the settings are the
Lab's own: `tests/access-migration/migration-map.ts` and `config.ts` beside it.

- `DATABASE_URL`, `PLATFORM_API_URL`, `PLATFORM_API_KEY`: as for the Lab.
- `ACCESS_KIT_FOLDER`: where export, records and report go. Required, and
  outside the repository: it holds the ids of people.
- `ACCESS_KIT_LAB_URL` and `ACCESS_KIT_ASKERS`, for `record` only: the address
  of the running Lab, and a file outside the repository with one read-only API
  key per role (`tests/access-migration/record-world.ts` shows its form).
  Revoke these keys afterwards.

The writes stay closed from step 3 to step 8, and every write of the
organisation answers `503 maintenance` meanwhile. Announce the pause with all of
these steps in it.

Routes that only read go on answering during the pause (`readsOnly` in
`src/server/access/maintenance.ts`). In a Lab with a type made from `sources`,
`consents/check` is no such route: there it also ends the open questions of a
source that left, so it waits like every other write. The guard sees that from
the registry; nothing has to be set.

**Two writes do not ask**, in every Lab the same (`PAUSE_EXCEPTIONS` in
`src/lib/access/maintenance.ts`): the mirror row of the organisation
(`ensureOrganisation`, `ensureOrganisationById` in `src/lib/rbac.ts`) and the
last use of a key (`rememberUse` in `src/lib/api-auth.ts`). Both happen while a
request is let in, also one that only reads, and the move compares neither.
`tests/unit/pause-exceptions.test.ts` holds the list to these two. A Lab adds no
third: whatever else writes, asks.

**Jobs in the pause** (`src/lib/access/jobs-wait.ts`, frame file):

- A sweep over all organisations puts `await openOrganisationsOnly()` into the
  `AND` of its query and finds the rows of a closed organisation on a later run.
- A job of one organisation runs inside `runOrPutBack`. Closed at the start, or
  ended by `assertWritesOpen`, it goes back into the queue for 2 minutes with
  all its tries. A wait is no try in the Lab's own rows.
- The transaction that saves asks `assertWritesOpen` again.
- A long run asks per unit, not once at its start: one mark of The Brain, one
  batch of `access-reconcile`, `access-purge` and `expire-notes`, one group of
  addresses in the deletion of a person. Closed meanwhile, it stops between two
  units, says `waiting` and is no failure; the next run goes on.
- An erasing with a step outside hands `asksBeforeOutside(registry)` to the
  package, so each part asks before it starts.
- A transaction that may take longer than a few seconds asks once more as its
  last statement, and rolls back.
- An access route that writes asks right before each write: `routeTransaction`
  before the first writing statement of a transaction, `platformMayWrite` before
  a request is made or held on the platform, `products.ts` before another product
  is told who is on a list. It may answer 503 although its first save stands;
  asking again finds it done. Two things are never refused: telling the other
  product what a save has just changed, and the 201 for a request that already
  stands on the platform (only its line in the protocol is missing then).
- The products client asks for the deliverer too: an entry that waits for a
  consent tells no other product anything while the writes are closed. A save
  only starts the deliverer: `onChanged` passes `outsideRequest`, or the
  deliverer would take what that request may still tell for its own.
- `putBack` must use a key the running job does not block: never the pg-boss
  policy `exclusive`, never `singletonSeconds`. Else the job is lost.
- A job that sends a mail or pays for a call commits "is being sent" BEFORE the
  effect and starts with a look at that mark, else it does it twice.
- The deliverer of the access events keeps running: it settles what the move
  needs. That is why `ACCESS_JOBS` does not hold it.
- `access-reconcile` waits for all organisations until the writes of the last one
  are open again, not only until its final run completed. In the pause that is no
  failure.

**What an operator sees of `access-reconcile`:**

- `status=complete counts=waiting=1`: the writes of one organisation are closed.
  Nothing was checked, for no organisation, nothing is wrong and no alert goes
  out. It is due again at its next run, the next night. The line may also hold
  the counts of the batches before the closing.
- The date of the last run in the health answer (`lastReconcileAt`) moves on with
  such a run, `keysDrift` keeps what the last whole night found. After
  `open-writes` nobody has to do anything; who does not want to wait for the
  night starts `npm run job -- access-reconcile`.
- `waiting` night after night: a pause was forgotten. No alert says so. Finish
  the move with `open-writes`, or take it back with `restore-owners`.
- `status=incomplete … error=migration_open`, with an alert: an organisation has
  a rehearsal and its final run is still to come. Its writes are open, and the
  check rests for everybody until the move is finished.

The platform's erasure of a whole organisation waits as well: it answers one
failed item and erases nothing, and the platform asks again after the opening.

**Due, and nothing sent.** `playOutside()` (`tests/support/outside.ts`) plays and
counts the mail door, the AI door and The Brain and refuses everything else.
`expectDueButSilent(outside, due)` is red when nothing was due, for every mail,
and for every call that does more than ask, also one that was refused and
swallowed. `due` is the job's own count, taken before the run.

1. **Rehearse.** `migrate --dry-run`, then `migrate`: the old code goes on
   working and does not read the lists. Repeat it as often as you like. Read the
   report: every difference is either a mistake in the map or a line for the
   accepted list, and that line is somebody's decision, not the builder's. When
   nothing is unexplained any more, take the backup.
2. **`record --as before`**, right before the final run: what every reading
   route says to everybody. What somebody changes between the two would look like
   a difference of the move.
3. **The final run**, `migrate --final`. It closes the writes of the
   organisation, takes a fresh export and computes everything again, because the
   old code went on changing things since the rehearsal. When it stops,
   `restore-owners` brings the old owners back and opens the writes, and the old
   code goes on as if nothing had happened.
4. **Switch the code** (release 2), still with closed writes.
5. **`record --as after`, then `compare`**: the same ids as before, apart from
   the accepted differences.
6. When `compare` stops, find out why before anybody writes. Until here the
   backup can be restored without losing anything a customer did.
7. **Tell the platform, and wait until the neighbours know** (contract
   24z.38 b). Set `products.access_model = 'lists'` for this Lab, when its
   routes are live and its entry in `EXPORT_SOURCES` has a reassign key of its
   own. Then restart every product that keeps the registry answer, or wait out
   its copy (Beyondles HorAIzon: 5 minutes). Only then open. Opened earlier, a
   share in a neighbour product asks no owner of this Lab. A departure asked in
   the meantime gets the pause answer, is asked again and is never counted as
   done. From this row on a departure is a case with `/api/platform/offboarding`
   and never the old hand-over call. Before it, a departure still calls
   `POST /api/platform/reassign-owner`, which hands over everything of the person,
   private things too (contract 18.2): "a private thing is never handed over"
   (owner's decision of 29 Dec 2026) holds only once the lists decide.
   A Lab whose things lie in slots of agents keeps a copy of the first slot
   files of Beyondles HorAIzon (contract 24z.38 e). After the restart and before
   `open-writes`, `run slot-circles` and `run compare-slots <this Lab's key>
   <that copy>` in Beyondles HorAIzon (`docs/ACCESS-MOVE.md` there) have to end
   with 0. What grew in between is taken back first: take the new people off the
   agent, or empty the slot. It is shared again after `open-writes`, which asks
   the owner. Somebody who may share those agents has to be reachable that day.
   A Lab that closes no writes, because it moves no data, sets the row after its
   release; the restart or the wait follows then.
8. **`open-writes`** (`tests/access-migration/open-writes.ts`), and with that the one message each owner gets about the
   move, if there is one: the platform knows its kind only when the new release
   runs. The command refuses while no final run has completed.
   Before it opens, it marks everything the old code wrote into The Brain for
   another circle than the list names now, and prints the numbers by type. It
   needs the same `ACCESS_KIT_FOLDER` as the final run, with
   `access-brain.<organisation id>.json` in it. When the file is missing or not of
   the final run, or a mark cannot be set, the organisation stays closed and the
   command says why. A type with `entriesOf` in `src/lib/access/hooks.ts` needs
   `brainToday` in `migration-map.ts`, else `migrate` does not start. The Lab's
   `open-writes.ts` asks `brainMapProblem(config)` for that before `migrate`, and
   calls `markAfterMove(config, org)` before it opens; both come from
   `tests/support/brain-after-move.ts`, and a Lab without the two calls is red in
   `tests/unit/parity.test.ts`. What has a
   follower with `entriesOf` and is no type of the registry (a report over things)
   needs its line in `MADE_TODAY` of `migration-map.ts`. Start no dry
   run and no rehearsal after a held final run: it overwrites that file.
   After it opened, the command starts one run of the follower for this
   organisation (`startFollower`, about a minute at most), because until then the
   old text can still be read in the wider brain. It prints how many marks still
   wait and how many are refused, and ends with 0 also when that run fails. To go
   on at once: `npm run job -- brain-follow`, which works for all organisations.
   The command needs `BRAIN_API_URL`, `PLATFORM_API_URL` and `PLATFORM_API_KEY`
   in its environment, else every mark waits. A Lab with a writing type hands
   `startFollower` to `runWithOpening` in `run.ts`, or `tests/unit/parity.test.ts`
   is red. `tests/db/brain-first.db.test.ts` holds the run.

The code switches for all organisations at once. **With more than one** every
one of them needs a final run that passed before any may be complete: run
`migrate --final --hold` for each, then `complete` once, without `--org`. It
completes all or none and names the ones that are missing; `config.ts` tells it
every organisation of the database. Until `complete` each one can still go back
with `restore-owners`, and when one stops, all of them do. Then steps 4 to 8:
5 for each organisation, 7 once, and 8 for each.

After a completed final run the script refuses to run again for that
organisation. The way back is then the backup.

A product that closes no writes (it moves no data and pauses nothing) sets its
row after its release; its neighbours are restarted or wait out their copy
there too.

## Work without a person

A job that reads across lists needs no caller but a **named read**: one function
per read in the Lab's own `src/server/access/job-reads.ts`, each with a line in
`ACCESS_UNFILTERED`.

- It returns rows. It neither takes nor returns a `Caller`.
- It never creates, shares or erases. A result for one owner is created with
  `forPersonUserId`.
- Before an effect outside the right is asked again, at that moment.

`ownJobCaller(organisationId)` is this Lab itself. It sees what stands on a list
for `svc:<lab>` and nothing of the company. No page, route or action may use it.

Another product that asks with a classic token and no person sees only what is
shared with `svc:<product>`. A Lab that still needs the old sight sets
`oldSightWithoutPerson: true` in `CALLER_OPTIONS` (`src/lib/platform/access.ts`)
until the last step. It never changes anything for an agent or a person.

**Jobs and the trash.** A query in `src/server/access-unfiltered.ts` leaves out
what is in the trash or locked: `{ AND: [NOT_HIDDEN, …] }` from
`src/lib/access/jobs-wait.ts`, in SQL both columns with `IS NULL`. For a thing
inside another one it asks for the parent too: `{ note: NOT_HIDDEN }`. Else the
function stands in `src/server/access/sees-hidden.ts` with a reason. A job that
imports, mails, publishes or pays never stands there.
`tests/unit/hidden-rows.test.ts` finds every such query. It reads text and errs
on the side of red.

## Groups only this Lab knows

Write the functions in `src/lib/access/lab-principals.ts`; `src/server/access`
passes them on. `labPrincipals` says which groups a person has. `checkLabGroups`
is the guard at every save: answer ok only for a group of
`caller.organisationId`. `labGroups` gives names to the search, only those the
caller may know, never a right. Whoever offers it also writes `checkLabGroups`,
`labGroupLabels` and `membersOf`, else `tests/unit/access-wiring.test.ts` is red. The
type needs `lab_group` in `allowed`. A share with a group sends no message, as
with the whole company; the members of a group that manages a thing are told.

Machines without a person: put the names into `GROUPS_WITHOUT_PERSON` in
`src/lib/access/machine-groups.ts`, once. Every company key and every run of a
team or the company carries these groups, at whatever level a list gives them,
and the tenant export holds what they see. Use them for reading. A name in
`ADMIN_LIKE_GROUPS` is refused.

## A new thing for the place, or for one person

**Who may create a thing of the place is your check: put the role into the
manifest and into the service.** The shared package does not ask it.

- **A type that always belongs to the place** (a company profile) declares
  `placeAtCreate` in the registry: who holds it and which list it starts with.
  The type decides, never the call. When a person's action creates the thing,
  the product gets no entry on it. When the product creates it without a person,
  `svc:<lab>` gets change.
- **An admin puts a normally personal thing into the place:** check his role,
  then `ownershipOfNew(ownJobCaller(org), type, { insideParent: false, askedBy: actor.caller })`.
  `askedBy` stands in the protocol only and gives nobody a right.

  ```ts
  if (!isProductAdmin(actor.access))
    throw new ServiceError("forbidden", "Only an admin may do this.");
  const ownership = await ownershipOfNew(ownJobCaller(org), "note", {
    insideParent: false,
    askedBy: actor.caller,
  });
  ```

- **A job makes something for one person:**
  `ownershipOfNew(ownJobCaller(org), type, { insideParent: false, forPersonUserId })`.
  A former member gets nothing: it answers `forbidden`.
- Leave both options out when they do not apply. `undefined` throws.

## When a person is erased

What nobody else ever saw is erased through the shared package, with `onPurge`
for the thing and what lies inside it. Only shared things go to the successor
(decided by the company owner, 29 Dec 2026, contract 24z.39). Shared is also what
something others can use works with, although nobody else is on its list. The law
is the one other reason: a type with `retention: "keep"` or `"keep-at-departure"`
goes to the successor. Data of outsiders and something planned hand nothing over.

**Open, waits for the owner's word:** the deletion of a person's ACCOUNT does not
count as an explicit request to erase what is `"keep-at-departure"`. Law before wish:
until the owner says otherwise it stays, and the successor gets it.

- **What nobody can prove private waits.** Its history is not known, or nobody can
  say who else can use what works with it. It goes into the trash with a date in 30
  days. The shared package writes a mark beside such a date (`dated-<type>` in
  `access_offboarding_items`), and `deletedBy` stays as it was. The deletion answers
  "failed": how many wait and until which day. With up to 200 things nothing is
  handed over in the meantime. After that day the nightly job or the next deletion
  erases them, except what another product still has to answer about: that waits on in
  both, and the answer says so. The date must be committed, so `dateWhatWaits` runs before the
  transaction of the deletion, which opens only when nothing waits. Inside it
  `eraseNeverShared` throws `WaitsForTheNightError` for one that came up since.
- **The order of a deletion:** ask the other products, give the dates, let The Brain
  forget, erase what lies outside, then the transaction. A failure in The Brain
  never keeps the 30 days from starting. A type that says too little about itself
  does not either: the types after it get their dates first.
- **Ask again every day until the answer is "done"**, also after the day the answer
  names. The platform repeats the deletion at least once a day. A repeat before the
  date hands what others turned out to need to the successor of that call; on the date
  the nightly job hands it on (next point). No return of the person while his deletion
  runs: what it dates after the return is not given back in that case.
- **The night asks before it erases.** What a departure dated, by the lock of an
  offboarding or by the deletion, is never erased by its date alone. `access-purge`
  asks who else uses it, here and in the products `otherProducts` names
  (`src/server/access/sources.ts`), the same question as the deletion.
  - Others use it, it holds a part of somebody else's, or the law keeps it: the same
    night hands it to the successor the departure named, open and without lock or date.
    `handedOn` counts it, and the log says `ACCESS_PURGE_HANDED_ON` once. After a
    departure the platform closes the case after 30 days and never asks again, so
    nothing may wait for a later call. Without a successor it goes to the admins of the
    Lab (`group:product-admins:<lab>:<organisation>`), who can read it from then on. The
    company owner said yes to that.
  - A product does not answer, says that it cannot tell, or nobody can be asked: it
    waits, `later` counts it, and the log names the silent products in `waitsFor`. The
    next night asks again.
  - What is due for three days or more and still there, for whatever reason (a silent
    product, a step outside, an error, a refusal), stands in `overdue`. Then the run
    ends `incomplete` with the reason `overdue`, and the desk writes to a person. In the
    first nights nobody hears of it. When the night of one organisation breaks off, the
    others still get theirs, and the run ends with `failed`.
  - Nobody could prove a use after a real answer: it is erased.
  - The night does not ask about a date somebody set in his own trash.
- **"Nobody can be asked" is not "nobody can use it".** `otherProducts` returns the
  client, `null` when there is none right now (everything another product works with
  waits), or `NO_OTHER_PRODUCTS` in a Lab whose things no other product can use. A
  forgotten client is never read as that word. The word only says that no row will name
  another product. When one does all the same, the word is wrong: the thing waits like
  for a silent product, neither the night nor a deletion erases it, and an error names the
  product. Until somebody corrects the word or the row, the deletion of that person is not
  done.
  Cost: one question per person, product and type for each 200 things, and a few
  small reads for each dated thing. Thousands in one night have not been measured.
- **"Done" is checked, not assumed.** At the end of its transaction the deletion
  counts what still belongs to the person, over every type of the registry. If
  anything is left, all of it is taken back and the answer is "failed", with the
  number: somebody has to look, because asking again does not help by itself.
- **A type needs the organisation column** when its table holds rows of more than one
  organisation. The shared package cannot tell them apart otherwise. The nightly job
  refuses a type without one.
- **A date given in doubt is taken back** when it turns out that others use the
  thing: the shared package clears it on the hand-over, when a departure hands the
  thing over, and when the person comes back, and calls `onShown`. A date the person
  set himself, in his own trash, stays, whoever stands in `deletedBy`. What an agent
  or a colleague had thrown away before waits in the trash again without a date. He
  can also take a waiting thing out of the trash himself. Never clear such a date in
  the Lab, and never tell it by `deletedBy`.
  The older door `reassign-owner` hands over everything on purpose and judges
  nothing: a thing that waits in doubt goes to the successor with it, open and
  without its date.
- **A question runs no hook.** To know what would happen, the template asks the
  package to erase, in a savepoint that is taken back. What a hook did outside of
  the database would not be taken back, so it asks with `forQuestions(registry)`,
  which calls no `onPurge`, no `onHidden` and no `begin`. `onPurge` runs once, and
  only for what is really erased. Whoever asks such a question himself does the
  same. A hook touches the database alone, all else belongs into `outsideErase`.
- **`onHidden` ends what is planned.** A schedule keeps nothing any more, so a
  thing that waits is in the trash while its reminder, job or channel is still there.
  The hook is called for that thing and not for its parts: end what the
  parts have planned as well, also of a part that names nobody. The example notes
  plan nothing; that the hook is called is held by
  `tests/db/person-erased.db.test.ts`. A Lab that plans something adds a test
  that nothing of it runs afterwards.
- **Every type needs `retention` and `offboardingFacts`**, contained types too.
  Without them the deletion of a person answers "not done".
  `tests/unit/parity.test.ts` checks it.
- **A private thing that a Capability works with.** The template asks
  Beyondles HorAIzon (`src/server/access/products.ts`, `USING_PRODUCTS`, set as
  `products` in `pendingSources`) with `things/summary` and `soleUserId`, before
  the deletion's transaction. A plain `othersCanUse: false` for every Capability
  lets the thing go with the person at once, a plain `true` for one hands it over.
  A Capability that product does not know is doubt: the thing waits 30 days and goes
  then. When the product cannot judge it (`null`), when there is no platform door, or
  when a row contradicts `NO_OTHER_PRODUCTS`, there is no answer yet: the thing gets its
  date too, and neither the night nor a repeated deletion erases it after that date
  before somebody has answered. The deletion stays "failed" and says that somebody has to
  look. Two products whose private things use each other wait for each other like that:
  take out one of the two rows. No usable answer at all decides nothing: the deletion is
  not done, and the next one asks again. The answer names the products that were silent.
  `askSoleUses` says all of that in one list: `cap:…` only he can use it,
  `others:cap:…` others can, `unknown:cap:…` the product does not know it. Only
  `others:` proves that a thing is shared. What is not in the list has no answer, so
  never read "not in the list" as "others use it", and never as "not known there" either:
  the first hands a private thing over, the second erases one that others may need.
  Hand the list on as it came, `undefined` included. Ask about a thing together
  with everything it is judged with: `askWhoUsesThem` also asks about the container
  a part takes its list from (`containersOf`), with everything in that.
  There is no setting of its own, the address comes from the platform's registry
  and the token from the platform door (`tests/unit/access-products.test.ts`,
  `tests/db/person-erased-products.db.test.ts`). A departure asks the same way:
  `src/server/access/routes.ts` hands `accessProducts()` to `createAccessRoutes`
  (`tests/db/access-routes.db.test.ts`); while a product does not answer, the
  doors `offboarding/inventory` and `access/owned-shared` say
  `503 ACCESS_UNAVAILABLE`. With it the dialog asks
  Beyondles HorAIzon about its Capabilities as well, and a link from there can
  prove itself. A Lab whose things no Capability can use leaves `products` out in both
  places, does not copy `products.ts`, and writes
  `export const otherProducts = () => NO_OTHER_PRODUCTS;` (from
  `@/lib/platform-client/core/access-list`) in `sources.ts`. A row that names a
  Capability all the same makes its thing wait, and after three days the run of
  `access-purge` ends `incomplete` until somebody corrects the word or the row.
  A product that can work with a thing of the Lab and is not in `USING_PRODUCTS`
  can never be asked: the deletion of that person is never done, and the answer names
  the product and says that somebody has to add it. Which ones can be asked stands in
  `askableProducts` (`src/server/access/sources.ts`); a Lab without `products` writes
  `export const askableProducts: readonly string[] = [];`.
- **Company keys the person made** are revoked before his id is cleared from
  them, also those of an administrator, which a departure leaves running
  (`tests/db/company-key-maker.db.test.ts`). A scheduled job that used one needs
  a new key.
- **What The Brain holds** of what goes now is forgotten before the rows go, by
  address and by the starts of `prefixesOf`
  (`tests/db/person-erased-night.db.test.ts`). `dateWhatWaits` says what that is
  (`going`). What the successor gets keeps its entries until it has moved, and what
  waits is forgotten through the mark of its `onHidden`.
- **What has to stay, stays whole:** the sections that follow a note go with it to the
  successor. A lock that an offboarding set before is opened, or he would never
  see it and the night would erase it.
- **The person's own outside account** (`offboardingFacts` says `personal`) is
  handed over only while somebody else can use it today: an entry on it, on what
  it lies in, or on a part nobody owns. That it was shared once, was shared by the
  old column, or holds data of outsiders does not count. `personal` is asked before
  `retention: "keep"` and `"keep-at-departure"`, so such an account is erased with
  the person as well. If the shared package refuses that (`PRIVATE_ACCOUNT_WAS_SHARED`,
  `PRIVATE_ACCOUNT_MUST_KEEP`), the answer is "failed, ask again": the account
  stays his, and stays locked.
  Usually the person leaves first and is erased later. The offboarding then has
  handed over what the account lies in, and the account stays behind, locked or in
  his trash. Nobody uses it there, so it does not follow. The deletion answers
  "failed, ask again" until the nightly job has erased the account, at most 30
  days after the lock.
  An account that is a part of something else needs the person in its owner column,
  and it is erased before what contains it is handed over: keep contained types
  first in `PERSON_PLAN`.
- **An outside account with something in it that has to stay**, a part nobody owns
  that others work with, gets no date from the deletion, and the answer says so.
  Somebody has to look: move that part away, then ask again. Data of outsiders in
  it keeps nothing: the account is erased with it.

  The nightly job does not ask who works with a part of an account. One that got its date
  another way, from the lock of an offboarding or in the trash, is erased with that
  part when the date comes.
- **A type with `outsideErase`** is erased before the transaction, thing by
  thing: see "Erasing something that also lies outside".
- **Somebody with more than 200 things, shared or not:** they are erased and
  handed over in small transactions first, for about a minute together with the
  outside steps. Every batch of 25 is judged, gets its dates, is forgotten in The
  Brain (`forgetFirst`) and is erased before the next one begins. When The Brain
  fails, nothing more is erased, and the rest of the minute gives dates
  (`dateWhatWaits` with `until`). What has to stay goes to the successor in the
  same step in which it is found, so every run comes further. What is left is
  "failed, ask again", and the next run goes on from there. Something that has to wait does not stop the
  others: the private things that can go are erased, and what others are proven to
  work with, or the law keeps, goes to the successor in the same run. Only what
  others saw waits with it, and is handed over after the night.
- **A refusal says why.** When the package refuses for a reason no retry changes
  (`FACTS_MISSING`, `RETENTION_MISSING`), the answer names the type and the code
  (`RefusedError`).
- `src/server/services/platform-delete-member.ts` belongs to the Lab. Take
  `askWhoUsesThem` with the `catch` around its call, `whoIsSilent`, `hasVeryMany`,
  `erasePersonalFiles` with `going`, `eraseWhatLiesOutside`, `settleManyFirst`,
  `theyWait`, `andWhatWaits`, `addedUp`, `forgetFirst`, `waitingFor`, `takenBack`,
  `datesFirst` with its three calls, and the branch for `WaitsForTheNightError`
  over from the template, in the order they stand there, and hand `soleUses` to
  `eraseNeverShared`, `handOver` and `eraseByNight`. `hasVeryMany` is asked first. `holdsWhatStays` asks with `forQuestions`.
  Without the call of `dateWhatWaits` a person with one thing in doubt can never
  be deleted: the transaction stops at it every time, and no date is ever set.
  Without the call before the transaction a type with `outsideErase` is refused with
  `OUTSIDE_FIRST`.

## Erasing something that also lies outside

A file store, an account at a provider: `outsideErase` in the registry, with
`begin` and `run`. Every way that erases takes the same three steps:

1. In a transaction the package checks that nothing stands against the erasing,
   and `begin` sets your mark on the row.
2. Outside of every transaction `run` erases what lies outside. Only `"done"`
   lets the row go. `{ later: "CODE" }`, an error and an answer that comes too
   late all mean: not now.
3. In a second transaction the package checks again and erases the row.

**Your outside step must be repeatable:** every try starts at step 1, also after
step 2 has worked. It can only delay, never skip a check. While the mark stands,
`beforeRestore` answers `{ code: "ERASING" }`, on this type and on the type it
lies in, and `beforeChange` lets `purge` through.

**Somebody comes back from an offboarding while one of his things is being
erased:** that thing stays locked and is erased, and all others open. Only the code
`ERASING` stops an unlock, and only for a type with `outsideErase`.

**The Brain: forget first, then write.** What stands there for another circle
than the list names now is forgotten before anything new is written. The runner
does it in this order. A Lab only sets the mark (`markForBrain`) and never calls
`remember` itself. What was just changed goes before older marks
(`tests/db/brain-first.db.test.ts`). A forget or a write nobody answered may
still arrive, so the mark waits out its lease and the next run forgets first;
it never counts as done (`tests/db/brain-marks.db.test.ts`). The reasons and the
answers stand in docs/FRAME.md, section 4a.

## Deletable, expires, keep at departure, keep

`retention` of a type says what may happen to it for good.

| Value                 | Owner deletes for good | Night, after 30 days in the trash | Product erases it as expired | Its owner leaves or is erased, never shared | The organisation is erased |
| --------------------- | ---------------------- | --------------------------------- | ---------------------------- | ------------------------------------------- | -------------------------- |
| `"deletable"`         | yes                    | yes                               | no                           | erased                                      | erased                     |
| `{ expires: true }`   | yes                    | yes                               | yes                          | erased                                      | erased                     |
| `"keep-at-departure"` | yes                    | yes                               | no                           | goes to the successor, else the admins      | erased                     |
| `"keep"`              | no, 409 `MUST_KEEP`    | no, counted as skipped            | no                           | goes to the successor, else the admins      | erased                     |

**Choose keep only if the law asks for it, because the owner cannot erase it
either.** What may not get lost because somebody leaves, and may go when a person
deletes it, is `"keep-at-departure"`: signed documents and recordings. Its trash
shows the day like that of any other thing. `trashable: false` is a separate choice:
nobody can delete the thing at all (409 `NOT_TRASHABLE`), and the trash does not list
the type. It does not go with `"keep-at-departure"`: without a trash no person can ask.

Three things to know about `"keep-at-departure"`:

- **A container takes it along.** Who deletes a project or a folder for good, or lets
  its 30 days in the trash end, erases the recordings in it too.
- **Thrown away by its owner before he left, also the day before:** his date goes on.
  The successor or the admins get it in the trash, and it is erased on that day unless
  they take it out. Nothing tells them. **Open, waits for the owner's word.**
- **Before a type takes the word**, look for its rows that are locked without a date.
  The night does not find them, so nobody hands them on.

The trash says of a kept thing that it is kept, and shows no day. A thing that
contains a part of a kept type is kept as well. A Lab whose own words promise 30
days (in the template `deleteHint` of a note and the `intro` of the trash page)
changes them for a kept type.

## Rows of a catalogue beside listed rows

A table may hold rows for every customer beside the rows of one organisation. A
catalogue row has the organisation NULL (never an empty text), no owner, no place
and no list. The package does not know it: every access route answers 404 as for
an unknown id, and the nights leave it alone.

- **Read it apart.** The catalogue with a query of its own,
  `organisationId: null`, listed in `ACCESS_UNFILTERED` with the reason. The
  listed rows with `whereAccess` in a second query. Never put both into one `OR`.
- **Two rules belong into the migration**, `catalogueRules` in
  `tests/support/fixture-registry.ts` shows them: a check that a row without an
  organisation has no owner, no place and an empty `accessKeys`, and a trigger
  that refuses a change between the two sides. The check alone does not stop a
  row of one customer whose owner and list are emptied in the same statement:
  every customer would read it.
- **The foreign key to the organisation** is `ON DELETE CASCADE`, never
  `SET NULL`.
- **Clean the catalogue rows that exist** before the first night, or the job
  writes keys for their old owner.

**A type without a title column** has `titleColumn: null` and
`titlesOf(tx, ids)`. It only reads. If it throws, who sees the thing gets 503 and
everybody else the usual 404.

`tests/db/catalogue-rows.db.test.ts` shows both.

## A number per group

The filter stands in the `WHERE` of the counted rows, before the `GROUP BY`, and
never in a `HAVING`. There it would only choose the groups, and each number would
tell about rows this person does not see.

```ts
const { text, params } = sqlAccess(orgId, caller, "see", {
  alias: "n",
  columns: accessRegistry.types.note.columns,
  firstParam: 1,
});
const perMonth = await sql.query<{ month: string; number: number }>(
  `SELECT to_char(n."createdAt", 'YYYY-MM') AS month, count(*)::int AS number
     FROM notes n
    WHERE ${text}
    GROUP BY month
    ORDER BY month`,
  params,
);
```

Each number is then as long as his own list for that group, and a group in which
he sees nothing does not appear. Parameters of your own start at `nextParam`. A
contained type joins its parent and hands it in as `parent`. A type with
`sources` is counted over the ids of `listPlan` (`n.id = ANY(...)`): the filter
does not know what a thing is made from.

`tests/db/grouped-counts.db.test.ts` runs this very example.

## A step of your own when a person leaves

`leaving` in `src/lib/access/lab-principals.ts` has three functions:

- `inventory`: numbers under your own words, never a type name.
- `execute`: runs before anything is handed over. `{ code }` refuses with 409 and
  undoes its writes. Without a successor the work goes to the place.
- `reinstate`: takes it back.

Each runs in a transaction and can run again for the same case, so it must reach
the same end. `execute` writes the case id next to every row it moves, and to whom
the row went. `reinstate` takes back only rows with this case id that are still
where the case put them, and empties both columns: work that the successor gave to
somebody else since, or that another case moved, stays. A second `execute` without
a successor takes nothing back. No network call. If somebody can have open work
and own nothing, also write `personHadAccess`. The mocked `leaving` in
`tests/db/lab-groups.db.test.ts` is the pattern to copy, with a test for each of
these.

The template wraps `leaving` in `src/server/access/service.ts` with
`countingKeysWithoutMaker`: the inventory then also says how many company keys
name no maker (`company_keys_without_maker`), because nobody can tell whether the
person who leaves holds one. It blocks nothing, and your three functions stay as
they are (`tests/unit/company-key-maker.test.ts`).

## People who are not here

`src/lib/access/people.ts` answers `personsMay`, `principalMay`, `peopleBehind`
and `whoHears`, and `callerOfStored` gives the caller of whoever set up a stored job.
A job says which of three it was (`StoredStarter`): `person` at the screen, `key` for a
key of this Lab, and `member` for a person who came by an outside program or by a
Beyondles key. Store `member` whenever `caller.actsAsMember` is set and the key is none
of this Lab, with `keyId` and `scopes` as they stand in the caller. As `person` the job
would wake up with the admin roles the call did not have.
`null` or "no" means gone. "unknown", `complete: false` or a thrown
`AccessUnavailableError` means that nobody could tell. **Unknown never sends and
never deletes:** wait, and never treat it as a no. The answers say who has access,
so they never go to a browser. Only services and jobs import the file, never a page, route, action or
browser file; `tests/unit/parity.test.ts` checks it.

## After a slow or paid call

In between somebody may have left or lost the thing. Save or send through
`saveIfStill`, show through `showIfStill` (`src/lib/access/load.ts`), with

- `fromToken: cameByToken(actor)`,
- one word in `what`,
- in `also` everything whose content went into the call.

To send something, take the decision and write that it is being sent inside
`work`, and send after the function returned.

Refused is 404 or 403: `work` did not run, and the protocol gets one line
`access.result_withheld` without a title. 503 means that nobody could tell, or
that the writes closed (`saveIfStill` only).

## Own rows that point at a thing

A bookmark, a reminder or a draft may hold the id of a thing its owner loses
sight of. The row stays and does not say that the thing exists: taken off the
list, in the trash and erased read the same, and shared again the id is back.

- **In the answer, never in the table**, the id is emptied: `visibleIds` and
  `blankHidden` (`src/lib/access/pointing.ts`), with a copied title in `also`.
- **A filter** goes through `filterId`. **A save** goes through
  `requirePointable` in its own transaction; with several things ask in the order
  of their ids.
- **The column** gets `ON DELETE SET NULL`, in release 2, when the old code no
  longer writes. A unique key over it then allows several empty values, and the
  Lab must want that.
- **The proof** is `probePointing` (`tests/support/pointing-probe.ts`), with
  `filter` and `words`. `tests/db/pointing.db.test.ts` shows it.

## Things made from other things

A summary over several notes. As a type of the registry it declares `sources`, as
a report that is no type its follower has `madeFrom`. Nobody sees more of it than
of every source.

If the Lab writes it into The Brain, the follower of **every** source type names
it in `alsoMark`. Else it stays in the brain of the company after one source was
narrowed. Which follower names what only the Lab knows, so it proves it on real
rows: one test in `tests/db` for each such type, with a source of every type it
can have.

```ts
expect(
  await madeFromGaps(sql, brainFollowers, {
    type: "report",
    id,
    organisationId,
  }),
).toEqual([]);
```

**A container names it too, also when its parts do.** A report over notes and
their sections: the follower of a note names the report itself. That a section
names it does not help a note without sections, so `madeFromGaps` judges every
source by its own follower.

`madeFromGaps` is in `tests/support/made-from-check.ts`. A Lab without the call is
red in `tests/unit/access-wiring.test.ts`. It wants exactly this form: the type
written into the call, the answer asserted, and nothing skipped in that file but
for a missing database (`describe.skipIf(!url)`). `tests/db/made-from.db.test.ts`
shows it with followers of its own.

## Open to people without an account

One switch, two yeses. The entry "everybody with the link" belongs to the owner.
The Lab's column (active, published) belongs to whoever may change the thing.
Never decide by the column alone.

- **Declare** one `PublicSwitch` per type in a file the registry can load, with
  the types from `src/lib/access/public-follows.ts`, never from
  `public-switch.ts`: that one is for the server only, and
  `tests/unit/parity.test.ts` refuses it anywhere the registry reaches.
- **When the entry goes, the column goes off.** Hang `publicFollows(sw)` on
  `onAccessChanged` of the type, after the memory hook if the type has one:

  ```ts
  hooks: {
    ...memoryHooks,
    onAccessChanged: async (...a) => {
      await memoryHooks.onAccessChanged?.(...a);
      await publicFollows(sw)(...a);
    },
  },
  ```

- **A service that switches** asks `assertWritesOpen`, then calls `requireThing`
  and `switchPublic` in `withAccessTx`, then `accessChanged()`. It commits on
  `waiting` too, or nobody was asked. A screen recognises `NotPublicError` for
  its own words.
- **The public page** asks `openToPublic(sql, row.organisationId, row, sw)` at
  every visit and hands out `publicParts(row, [names])`, never the row.
- **A part needs an entry of its own.** If the thing around it has to be public
  as well, ask `openToPublic` for that one too.
- **After a restore from the trash** a page whose entry and column both still
  stand is open again. A Lab that does not want that switches the column off in
  `onHidden` and names it in `onShown`.

`tests/db/public-switch.db.test.ts` shows it on two test tables.

## Things that use other things

The template has none: a note can be used by an agent of another product, and
uses nothing itself. A Lab whose things have slots for other things (a mailbox, a calendar, a
document) follows these rules of the shared package; the whole text is
`platform-client/HOST-CONTRACT.md` in beyondles-shared, section 9.

- **Before a run touches the used thing** ask `grantThroughSlot` with the `slot`
  it works through and the rows of `loadConsentsOf`. The answer holds the
  `scope`, and the run stays within it. Without `slot` it throws
  `SLOT_NOT_NAMED` when the same thing is in two slots with different limits.
  Never read `scope` from a row yourself.
- **A slot that is filled** is told with `registerConsents` (a thing of this Lab)
  or `consents/register` (of another product), with the whole circle, also when
  nobody had to be asked. **A thing that replaces another one** is registered
  first, and then the old one is ended (`endConsentsFor` or `consents/end`).
- **Once after the move:** register every slot that was filled before and needed
  no question. Without its row a run without a starter gets nothing there.
- **A container that speaks from what lies in it** (a chat page with documents that
  have their own list) names each of these things in `usedThings` of the container,
  with one fixed slot, for example `source`. Else nobody is asked when the container
  opens to more people. The first time it opens further after the move asks once,
  also about an entry that was agreed to before, unless the move brings the consent
  for the slot along. A type with `containerEntry` whose container has no
  `usedThings` is red in `tests/unit/access-wiring.test.ts`.
- **`usedThings` answers an empty list** for a thing that is erased, never an
  error: the package asks right after the erasing.
- **A list in another product** decides by itself. A person whom an owner has
  not let in yet waits (`access_pending_entries`) and comes in as soon as the
  owners agreed for this one person; whether the one who asked may use the thing
  does not matter for that.
- **A number of people** with `morePeople` set is a lower bound: "At least 12
  people", "Mindestens 12 Personen", never "More than".

## Five words of the manifest

The level on a thing says most. For the rest, one example each; the rules stand in
`src/lib/doors/door-contract.md`.

- **`and`**, a step on top of the level:
  `{ kind: "thing", type: "post", level: "change", idParam: "postId", and: { needs: "publish-right", present: true } }`
- **`raise`**, a parameter that asks for more:
  `{ kind: "thing", type: "conversation", level: "use", idParam: "id", raise: [{ param: "format", equals: "csv", level: "change" }] }`
- **`company-thing`**, the one thing of a company, without an id:
  `{ kind: "company-thing", type: "company_profile", level: "see" }`
- **`credential`**, a key of the organisation and no thing:
  `{ kind: "credential", reason: "the site of the company sends its events" }`
- **`platform-operator`**, at the screen only, with `humanOnly`:
  `{ kind: "role", needs: "platform-operator" }`

## A Lab without any listed type

It keeps the frame and the checks. Its `src/lib/access/registry.ts` holds
`types: {}`, `export type AccessType = string;` and an empty
`SHARED_BEFORE_THE_LISTS`. `noUncheckedIndexedAccess` stays off in
`tsconfig.json`: with it the frame files would not compile over an empty
registry. `hasTrash()` is false then, so the shell shows no trash.

Write the reason once (at least 10 characters) and hand it as `noTables` to
`unfilteredAccessProblems` and to the access kit. With a type in the registry the
same line is a mistake. A Lab that writes into The Brain needs at least 60,
exported as `NO_TABLES` from the registry file, or block 14 of the frame check
stays red. That block reads one form only: `export const accessRegistry =
defineAccessRegistry({ ..., types: {}, ... });`, the one call in the file, with
plain names and nothing spread in. `tests/leak/no-types.test.ts` shows the nightly jobs and
the leak suite over an empty registry.

## A Lab that has the lists already

For a Lab built from an earlier state of the template. It takes
the synced folders at the commit that `.github/workflows/ci.yml` of the template
names, and every frame file (`node scripts/support/frame-manifest.mjs --list
--root <lab>` in a checkout of the template lists them). Then, in its own files:

1. `ci.yml`: the step of the shared check as in the template, with
   `with: { node: "22" }`.
2. The migrations `brain_mark_reason`, under the Lab's own next number, after the
   one that makes `brain_marks`, and `organisation_id_lower` (see "One spelling of
   the organisation": count first). A test that stores an organisation in capitals
   is refused by the database from then on.
3. `src/lib/platform/memory.ts`: the reasons of every forget and
   `brainAddressProblem`, which compares host and port. Every own call of a
   forget names its reason.
4. `src/lib/access/hooks.ts`: every follower without `entriesOf` decides.
   `neverWrote` only if no version ever wrote; without it its marks and deletions
   stay open while The Brain is not set up.
5. `src/server/services/platform-delete.ts`: `customer_leaves` and
   `prefixesToForget`.
6. `src/server/services/platform-delete-member.ts`: compare with the template's.
   It revokes the company keys of the person (`revokeCompanyKeysMadeBy`, before
   the maker is cleared), asks `askWhoUsesThem` first and hands `soleUses` to
   `eraseNeverShared`, `handOver` and `eraseByNight`, gives what nobody can prove
   private its date (`dateWhatWaits`) before The Brain is asked to forget, lets it
   forget only what goes, starts of addresses included, and gives a private
   account that stays its night. At the end it counts what still belongs to the
   person (`StillOwnedError`).
7. Keys: the action and the service of the key screen pass and store the maker
   (`madeBy`, `createdByUserId`, lower case, from the session). Own code that
   reads `kind === "worker"` also asks `beyondlesKeyId === null`. A Lab that
   stores the maker already needs the two revoking steps (6 and the service in
   8).
8. `src/server/access/service.ts`: `leaving: countingKeysWithoutMaker(leaving)`,
   and in `personToken` `getTokenAccess(claims)` in place of `callerOfPerson`
   (its caller and `claims.cp`; `KEY_CHECK_UNAVAILABLE` throws
   `AccessUnavailableError`, every other refusal is `null`).
9. Products: copy `src/server/access/products.ts` and
   `tests/unit/access-products.test.ts`; in `sources.ts` import
   `accessProducts` and `USING_PRODUCTS`, make
   `get products() { return accessProducts(); },` the first member of
   `pendingSources`, and export `askableProducts`. A test that assigns or deletes
   `pendingSources.products` uses `Object.defineProperty`
   (`tests/db/person-erased.db.test.ts`). Take
   `tests/db/person-erased-products.db.test.ts` and point it at a type of the
   Lab. A test of the Lab that holds the old answer (a used thing, one with
   data of outsiders, a schedule or an unknown history goes to the successor)
   is replaced by these and by `tests/db/person-erased.db.test.ts`. A departure
   asks too: in `src/server/access/routes.ts` import `accessProducts` and hand
   `products: accessProducts(),` to `createAccessRoutes`, and take along the test "a departure asks the product
   whose Capability works with a private note" of
   `tests/db/access-routes.db.test.ts`, pointed at a type of the Lab. In every Lab
   `sources.ts` also exports `otherProducts`, as in the template. Where no
   Capability can use a thing, skip this step but for two lines in `sources.ts`:
   `otherProducts` returns `NO_OTHER_PRODUCTS`, and `askableProducts` is empty.
10. `tests/access-migration/`: from `open-writes.ts` of the template the fifth
    parameter `start`, `startFollower`, `firstRun` and the two imports; in
    `run.ts` the arguments `undefined, undefined, startFollower`.
11. Tests to take along: `tests/leak/key-form.ts` with `keyScopes`,
    `tests/leak/register-door.test.ts`, `tests/unit/thing-links.test.ts`,
    `tests/unit/key-refusals.test.ts` and
    `tests/db/beyondles-key-no-worker.db.test.ts` pointed at the Lab's own doors,
    and, for a Lab that writes into The Brain, its own contract test
    (docs/FRAME.md, section 4a).
12. `CONNECTIONS_URL` in `.env.example` and in both services of
    `docker/docker-compose.yml`.
13. Links: `linkOf` in `src/server/access/outbox.ts` and `linkToCopyOf` in
    `src/components/access/access-server.ts` build the address with `addressOf`,
    as in the template. Take `tests/unit/thing-links-suite.test.ts` along where
    a type is opened in the Suite.
14. `suiteBaseUrl` answers `null` without a Suite address. A page of the Lab that
    links into the Suite leaves the link out then, as
    `src/app/(app)/settings/page.tsx` of the template does.
15. Calls to other products say their origin, see the next section. Take
    `tests/unit/call-origin.test.ts` along and add a case for every outgoing client
    of the Lab.

## A call that is passed on

A personal key acts as a member, and so does a program its person signed in to. The
next product cannot see that in a plain token and would give the full person back. So
a request that names a person also names its origin:

```ts
const origin = originOf(actor.caller, ["otherlab:read"]); // words of the TARGET
await tools.callTool({
  audience: "otherlab",
  organisationId,
  userId,
  origin,
  tool,
});
await brain()?.recall(
  { organisationId, userId, origin: originOf(actor.caller, ["brain:read"]) },
  query,
);
```

- `originOf` gives `"person"` for the screen and for a plain token of another Lab,
  and the key for a key. A chat, a run, a company key and a job are refused
  (`NO_ORIGIN`): they do not speak for a person. A person who comes by the plain
  token of Beyondles HorAIzon cannot be passed on either: nothing names a key there.
- Never write `"person"` by hand in the service behind a door. It belongs only where
  the call gives nobody a right, as in `src/server/access/products.ts`.
- Without an origin nothing is sent: `BAD_REQUEST`, or `VALIDATION` from the client of
  The Brain. The type check names every place that has not decided.
- **A job stores the origin** next to the person: the kind `key` or `member` of
  `StoredStarter` ("People who are not here"). `originOf` of the caller that
  `callerOfStored` gives then names the key again. With `keyId: null` it refuses.
  A job stored as `person` wakes up as the full person. Jobs for The Brain that were
  queued with a person before this copy have no origin and are dropped: let that queue
  run empty before the release.
- A sign-in through a door of the Lab's own (OAuth) hands `personCaller` the id of the
  sign-in as `keyId`, not the id of the hourly token. The id must be a uuid; from any
  other id the Lab derives a stable one.
- The platform goes first. One that does not know the request yet answers `400`, and
  the call fails. It never falls back to a plain token.

## One spelling of the organisation

The lists compare the id of an organisation exactly, in lower case: tables, derived
keys, filters, hand-over, deletion and export. `organisationIdOf`
(`src/lib/organisation-id.ts`) brings it into this spelling where it comes in, with
the Suite session and with a bearer token. An on-behalf token in capitals is refused.
The rule `organisations_id_lower` of the migration `organisation_id_lower` keeps
every other spelling out of the database. A Lab with a door of its own that takes an
organisation from a token or a call uses `organisationIdOf` there.

The migration stops when an organisation is stored in another spelling, and changes
nothing. **Count before the release**, expected 0:
`SELECT count(*) FROM organisations WHERE id <> lower(id)`. The platform only gives
out lower case, so a row like that was written by hand or by a test. When it did stop,
repairing the row is not enough: Prisma has noted the migration as failed and refuses
every later one until somebody runs
`npx prisma migrate resolve --rolled-back 0009_organisation_id_lower` once (a Lab uses
its own name of the migration).

**Never rewrite such an id without looking.** It may stand in the path of a stored
file or in a seal, and a changed row would no longer find its file or would count as
forged. In a Lab where neither is the case, `UPDATE organisations SET id = lower(id)
WHERE id <> lower(id)` changes every table with a foreign key along with it. Take a
backup first, and look at the tables without a foreign key by hand. Otherwise ask the
lead of the access lists.

## Mistakes the template already made for you

- `where: { ...whereAccess(...), OR: [...] }` shows everything the search
  finds: the later `OR` replaces the one of the filter. Always `AND: [...]`.
- A 403 for a thing somebody does not see says that it exists. Not visible is
  404, on every door, with the same words as an unknown id.
- A `loading.tsx` above a page that calls `notFound()` answers 200 for a
  missing thing.
- Counting before filtering, a "related" list, a file name in a download and
  the title of a browser tab all tell something about a thing. So does the
  sentence "you have no access to _Budget 2027_".
- `public` is never inherited. The public page of a note first showed the
  sections that follow it, so opening a note to everybody opened texts nobody
  had opened. A section of the template cannot be public at all: the type
  `note_section` allows no `public` in `src/lib/access/registry.ts`, so
  `/p/<id>` shows title and text of the note and never a section, a number of
  sections or a gap. A Lab that wants public parts gives their type
  `public: "see"`, asks `openToPublic` for every single part, and shows only
  those with an entry of their own.
- The caller comes from the credential, never from a header, a form field or
  the row.

## The last step

A Lab deletes `src/lib/access-rules.ts` and `src/lib/access-extra.ts` with
their tests as soon as block 31 names no file any more; the template has done
so. Not part of the move of one Lab: when every product has moved, the old
columns and the two derived fields `visibility` and `collectionId` in the
answers go away everywhere at once.
