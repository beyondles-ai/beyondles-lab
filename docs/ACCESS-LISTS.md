# How a Lab moves to the access lists

Checked on: 2026-12-24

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

### Release 1: the old rule on the new schema

1. **Sync the shared package** (1.19.0 or later) with the modules `share`,
   `platform-client` and `access-kit`. Generated files only, nothing by hand.
   _chore: sync beyondles-shared 1.19.0 with the access lists and the access kit_
2. **The guard that closes writes.** `src/lib/access/maintenance.ts`, the
   error code `maintenance` (503), and `assertWritesOpen(organisationId)` as
   the first line of every function that writes, jobs included. Without it a
   write during the final run is lost or opens something.
   _feat: add the maintenance guard for the move to the access lists_
3. **The tables and fields.** Copy migration `0004_access_lists` with the names
   of your own tables. It only adds. The owner column becomes nullable, because
   a thing of a place has no person as its owner. Old columns stay.
   Take `0005_consents_nobody_asked` with it: the row that says nobody had to
   be asked. A Lab that has the tables already adds it alone, and it runs before
   the shared code that writes such rows; it may be applied again.
   `0006_stamp_sections_that_left` is for a Lab whose contained things ran on the
   lists before the shared package stamped a thing that leaves its container. On
   every other Lab it finds nothing.
   _feat: add the tables and fields of the access lists_
4. **Export, deletion, retention, hand-over** know the new tables, and the old
   code reads, lists, exports and deletes a row whose owner is `NULL`. Access
   fields never leave the Lab in an answer; the export carries the entries, not
   the derived keys.
   _feat: carry the access lists through export, deletion and retention_ and
   _feat: delete a person from the lists through the shared package_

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

1. `record --as before`: what every reading route says to everybody today.
2. `migrate --dry-run`, then `migrate`: the rehearsal. The old code goes on
   working and does not read the lists. Repeat it as often as you like.
3. Read the report. Every difference is either a mistake in the map or a line
   for the accepted list, and that line is somebody's decision, not the
   builder's.
4. **The final run**, minutes before the switch: `migrate --final`. It closes
   the writes of the organisation, takes a fresh export and computes
   everything again, because the old code went on changing things since the
   rehearsal.
   The code switches for all organisations at once, so every one of them needs
   a completed final run before step 5.
5. It passes: switch the code (release 2), then `open-writes`. Until then every
   write of the organisation answers `503 maintenance`; the command refuses
   while no final run has completed. It stops: `restore-owners` brings the old owners back and opens the writes, and the old
   code goes on as if nothing had happened.
6. `record --as after`, then `compare`: the same ids as before, apart from the
   accepted differences.

After a completed final run the script refuses to run again for that
organisation. The way back is then the backup, so take one before step 4.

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
  `public: "see"`, asks `isPublic` for every single part with its parent, and
  shows only those with an entry of their own.
- The caller comes from the credential, never from a header, a form field or
  the row.

## The last step

A Lab deletes `src/lib/access-rules.ts` and `src/lib/access-extra.ts` with
their tests as soon as block 31 names no file any more; the template has done
so. Not part of the move of one Lab: when every product has moved, the old
columns and the two derived fields `visibility` and `collectionId` in the
answers go away everywhere at once.
