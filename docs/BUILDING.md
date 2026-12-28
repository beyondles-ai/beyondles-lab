# Building a Lab from this template — the guide for people

Checked on: 2026-12-24

This is the path from "I want a Lab" to "my Lab is live in the Beyondles
Suite", for anyone outside Beyondles who builds one. Beyondles developers use
the same template with the internal pipeline (`/lab-pipeline`); the repo
side is identical.

## 0. What you are building

A Lab is a web tool that lives inside the Beyondles ecosystem. Your users sign
in through the Beyondles Suite, the Lab appears as a tile in the Suite's
Toolbox, AI and mail go through the Beyondles platform (no provider keys in
your code), and every function of your Lab is available to Beyondles HorAIzon
agents as a tool. The Lab still does its own work: an organisation without
a single agent switches it on and gets its result. All of that is already
wired in this template. You build the
product: your data, your screens, your functions. `docs/FRAME.md` says what
the frame guarantees and what it expects of you.

There is no request step: anyone can start from this public template, under
its licence (`LICENSE`). What you agree to is asked once, when you submit
(section 4), in the [Lab Submission Terms](https://beyondles.ai/lab-einreichung).
Read them before you start building, because they matter: **with the
submission you grant Beyondles a comprehensive, non-exclusive right of use in
your contribution to the Lab, irrevocably and free of charge, also if the Lab
is not accepted.** Beyondles may use, modify, operate, pass on and sell it. You
keep using your own contribution; outside the Beyondles ecosystem only without
the template parts. You warrant that you are entitled to grant these rights
(you have agreements with everyone who worked on it, open-source parts are
under licences without copyleft, so no GPL, AGPL or SSPL without asking, and
the repository contains no secrets and no personal data), and you indemnify
Beyondles against third-party claims. Only owners and admins of your
organisation in the Suite can submit. The
Lab must pass the automatic check and a review by Beyondles; a Lab that leaves
the frame is not accepted.

## 1. Create your repository

Open this template on GitHub (the Suite page **Toolbox › Build your own Lab**
links to it) and use **Use this template → Create a new repository** in your
own account or organisation; private is fine. Then:

```bash
git clone <your repo>
cd <your repo>
npm run rename -- <name> "<Display Name>"     # e.g. invoicelab "InvoiceLab"
npm ci
npm run check:frame && npm test
```

`<name>` is one word, lower-case letters, ending in `lab`. It becomes the
subdomain, the Suite tile key and the platform product key, so choose it
once. The rename prints the few places only you can decide (ports, the one
sentence in `README.md`, the example object).

Your GitHub Actions run in your account at your cost. The checks they run
are the same ones Beyondles runs on acceptance.

## 2. Build

Work with Claude Code or any AI coding agent: `CLAUDE.md` and `AGENTS.md`
tell it what to touch and what never to touch. Without an agent, follow the
recipe in `CLAUDE.md`, section 3, for every function.

Run locally without any Beyondles system: `.env` with `JWT_SECRET=<anything>`
and `ALLOW_LOCAL_JWT=true`, a local Postgres, `npm run db:migrate`,
`npm run dev`, then `node scripts/dev-login.mjs` for a sign-in cookie
(`README.md`, "Run locally"). The platform door is off locally; AI and mail
calls answer "door not configured" until Beyondles provides keys on staging.

Screens: the frame around your pages (sidebar, topbar with "Back to Suite",
person menu, footer, no-access page, loading, error and empty states) is the
shared Beyondles frame in `src/components/app-shell/` and is never rebuilt or
edited (`docs/FRAME.md`, section 3a). Your pages only fill the content area:
start each with `PageHeader`, use `Panel`, `StatCard`, `StatusPill`,
`PageState` and the `by-app-*` classes, and take colours only from the names
in `src/app/globals.css`. Light only, no dark mode, every text in English and
German. German addresses the reader with the formal "Sie" ("Geben Sie Ihre
E-Mail ein", "Ihre Organisation"), or neutral noun style for labels
("Speichern"); never "du", "dein" or the informal plural "ihr/euch/euer".
`npm run check:frame` and `npm test` fail on informal address in
`messages/de.json`. Look at every page at 1440 px and 390 px wide before you
call it done.

Areas: every function belongs to one area of your Lab (`src/lib/areas.ts`,
`docs/FRAME.md`, section 5.3a). A person creating a Beyondles key in the
Suite chooses per area "no access", "read" or "read and write". Name the
areas in your customers' words, in English and German, one sentence each
(the template has "Notes" and "Worker keys"; replace "Notes" with your own,
keep "Worker keys" while the Lab has worker keys). Give every manifest
entry its `area`, and decide for every extra scope whether it is
`dangerous` and whether it may be on a Beyondles key (`LAB_SCOPE_FLAGS` in
`src/lib/scopes.ts`). An area scope stands in for `read` or `write` in its
own area only; extras such as `notes:delete` stay separate ticks. The Lab
publishes its function catalogue by itself (`GET /api/v1/functions.json` and
a push to the platform at start); you write nothing for the Suite.

Keys for programs: a person makes a key for their own program or agent in
the Beyondles Suite (Settings, Access), never in your Lab. Do not build a
screen, service, route or script that creates a personal key; the Lab's
settings keep only the worker keys its scheduled jobs need, with the note
and the Suite link the template shows. If your Lab has no worker job,
remove the worker key screen and the `keys` area too. Block 34 of
`check:frame` fails a personal key (`docs/FRAME.md`, section 5.4).

Keep these green at every step: `npm run check:frame`, `npm test`,
`npm run build`. Every message names the rule and the file. Every block of
`check:frame` fails, the cosmetic ones too; `docs/FRAME.md`, section 10,
lists each rule with its reason.

Your data model is complete:

- A setting exists in the API, in the form, and in both create and edit;
  nothing can be set in one place and not in the other.
- Every object you can create, you can also change and delete or archive,
  on all three doors. An object that may never change (an audit row, a
  signed record) is the exception; write why into `docs/HANDOVER.md`.

### Checklist for every screen (docs/FRAME.md, section 9)

Go through it for each page before you call it done. `check:frame` block 15
fails on some of it; the rest is read by the reviewer.

- [ ] German texts say "Sie", in short everyday sentences, without IT words.
      English next to it, same keys.
- [ ] No dash as punctuation and no arrow in any text. Two sentences or a
      comma instead.
- [ ] The page has a loading state, an error state with "Try again", an empty
      state and a no-access state.
- [ ] Every action that deletes or cannot be undone asks first and says what
      will happen.
- [ ] Success and error messages appear next to the button that caused them.
- [ ] A group of permissions is offered as plain levels ("View", "Edit",
      "Manage") with details on demand, not as a wall of tick boxes.
- [ ] Lists, links and tiles show only what the organisation has. No other
      product, not even greyed out. "Beyondles HorAIzon" is written in full
      and never named while it is hidden for the organisation.
- [ ] No cost, euro amount or token count on any screen, in `/api/v1` or in
      an MCP result.
- [ ] No usage figure in the Lab. Usage, package and limits are shown only
      in the Suite.
- [ ] Error texts come from `messages/`, never the server's own sentence.
      Dates show in the organisation's time zone, counts with proper plurals.
- [ ] A form keeps what was typed when it fails, and its button shows
      progress, so a double click sends once.
- [ ] Lists that are cut off say so and offer "more"; nothing stops
      silently.
- [ ] Mail to your customer's customers: the optional sender address with
      its hint, sent through `sendCustomerMail` (never `strictFrom`).
- [ ] Events a signed-in member should know (a job failed, a connection
      broke, something waits for them): sent with the shared `notify()`, a
      type in `src/lib/notification-types.ts`, a `dedupeKey` built from ids,
      English and German texts, a link to the page that helps. No own mail,
      push, bell or notification settings (`docs/FRAME.md`, 9.7).
- [ ] Personal data of your customer's visitors or contacts: an owner or
      product admin can erase one record and one person inside the Lab, on
      all three doors, with an audit line of counts only.
- [ ] Knowledge your Lab writes into The Brain that The Brain does not show:
      the customer can read it inside the Lab.
- [ ] Looked at in a 1440 px and a 390 px wide window, every page, every
      state.

## 2a. Tests that prove something

A green test suite is only worth what its tests check. These rules come
from tests that were green while the Lab was broken.

- **Fixed time.** A test that depends on "now" sets the clock with fake
  timers (`vi.useFakeTimers`, `vi.setSystemTime`). No date in a test may
  expire: a test that turns red next month by itself is broken today.
- **The real guard.** A test of an access check, a deletion guard or a
  release gate runs the real code. Mock only the network edge (the platform,
  The Brain), never the guard you claim to test.
- **A bug fix starts with a failing test.** Write the test that shows the
  bug, see it fail, then fix the code and see it pass.
- **Measure before you set a limit.** A time limit or a size limit is set
  from a measurement on realistic data, never guessed.
- **Every guard fails closed, and a test proves it.** For each guard
  (release gate, key check, captcha, quota), one test removes its setting
  and expects a refusal, never an open door.
- **Lists at size.** A list with more rows than its page shows "more"
  instead of stopping silently; test it with more rows than one page.
- **Two organisations.** Every service gets a test with a second
  organisation: a credential of organisation B reads, lists, counts,
  exports, changes and deletes nothing of organisation A, and a write takes
  the organisation from the actor, never from the body (FRAME.md rule R57;
  copy the "two organisations" test of `tests/db/doors.db.test.ts`).
- **The access list decides.** For every function one test one level too low:
  404 for somebody who does not see the thing, 403 for somebody who sees it.
  Neither answer, nor a list, a count or a page names a title, a number or an
  owner of a thing the asker may not see (FRAME.md section 3).
- **No agent needed.** One test runs the Lab's core action for an
  organisation that has no agent in Beyondles HorAIzon and gets the result
  (a Lab works on its own). Name it in `docs/HANDOVER.md`.

### Load test for every tsx entry

Unit tests never start your worker or scheduler, and vitest resolves
`server-only` by its own alias. So a tsx entry without
`--tsconfig scripts/tsconfig.json` passes every test and then crash-loops in
its container with "Cannot find module 'server-only'". For every long-running
or scheduled tsx entry:

1. Start it only as `tsx --tsconfig scripts/tsconfig.json <file>` (block 36a).
2. After the imports, before any work:

   ```ts
   if (process.env.TSX_ENTRY_LOAD_CHECK === "1") {
     console.log("tsx-entry-loaded scripts/worker.ts");
   } else {
     void main();
   }
   ```

3. Name it in a test with the exact command the image runs:

   ```ts
   import { expectEntryLoads } from "../support/tsx-entry-load";

   it("the worker loads", () => {
     expectEntryLoads({ file: "scripts/worker.ts", command: "npm run worker" });
   }, 120_000);
   ```

Block 36b fails while a Compose service starts a tsx entry that no such test
names. The template's own example is `tests/unit/tsx-entries.test.ts` (the
jobs runner).

## 3. Before you submit

- Replace the example object `Note` with your own objects, or delete it
  (`check:frame` block 8 fails on an unchanged template example file). It has
  five parts: the note, its sections (`note_section`, a thing inside a thing),
  the trash page, the public page `/p/<id>` with its line in
  `src/lib/public-paths.ts`, and the two types in `src/lib/access/registry.ts`.
  A Lab without public pages deletes the page and the line together, and gives
  no type `public` in `allowed`.
  With the `Note` model gone, delete its scheduled caller
  `ops/cron/expire-notes.sh` too; block 1 requires it only while
  `prisma/schema.prisma` still has the Notes example.
- Delete the example's own tests together with the example:
  `tests/unit/example-notes.test.ts` (notes table, migration 0003 trigger,
  `expire-notes` worker route, notes delete path), `tests/unit/headless-notes.test.ts`
  (scopes, tool descriptions and OpenAPI of the notes functions),
  `tests/unit/notes-pages.test.ts` (the screens), `tests/unit/summarise-button.test.ts`,
  `tests/unit/public-page.test.ts`, `tests/db/doors.db.test.ts` (one function at
  all three doors, two organisations, the worker route), `tests/db/notes.db.test.ts`
  (levels, trash, search and counts), `tests/db/note-sections.db.test.ts`,
  `tests/db/hidden-commands.db.test.ts` and `tests/db/memory-follows.db.test.ts`
  (The Brain forgets when a list gets narrower). Copy their cases for your own
  objects first. Keep every other test: the frame tests (`retention`,
  `key-areas`, `jobs`, the export and deletion coverage) read your own
  registry, areas, jobs and schema and must pass in your Lab. Frame tests
  that drive a door through an example function (`mcp-door`,
  `beyondles-key-door`, `parity`, `scopes`, `memory-door`) are pointed at one
  of your own functions, never deleted. The same goes for the tests of the
  access lists (`tests/db/access-*.db.test.ts`, `agents`, `export-access`,
  `export-visible`, `hand-over` and `null-owner` beside them, and
  `tests/leak`): they use a note as their thing, point them at your own types.
  `tests/leak/register-door.test.ts` belongs to every Lab with the route
  `consents/register`: point its `type` and `world.create` at a type with its
  own list.
- The tenant export holds the organisation's things only: what the whole
  organisation sees and what belongs to no person. Never add a table so that
  a colleague's private things travel along. `X-Exported-By` names the admin who
  exports and adds what that person sees; when nobody can check that person, the
  answer is `503` and never a shorter export. A Lab with files gets the exported
  rows as the second argument of `EXPORT_FILES` and yields a file only when its
  row is among them (FRAME.md sections 6 and 7c).
- Install both scripts of `ops/cron/` that your Lab keeps on the host.
  `access-nightly.sh` belongs to every Lab: `access-reconcile` repairs who sees
  a thing, `access-purge` empties the trash after 30 days, and `brain-follow`
  lets The Brain follow the lists (FRAME.md section 7a).
  Without its cron line the trash never empties by itself.
- Fill `docs/HANDOVER.md` completely. The **Not tested** section is read
  first by the reviewer; `npm run check:frame -- --release` fails while it
  is still the template's text.
- Agree retention periods for every table with personal data with the
  people whose data it is, and put them into `src/server/retention/registry.ts`.
- Make sure the repository contains no secret, no customer data and no
  password (also not in `docs/`).
- Tag the commit you submit and push the tag
  (`git tag submit-1 && git push --tags`). Wait until the CI jobs
  `Quality Gates · app` and `Migrations · postgres` are green on exactly
  that commit.

## 4. Submit

In the Suite, on **Toolbox › Build your own Lab**, fill in the one form: the
repository address, the tag, the Lab name, the display name, the one
sentence, the four questions (mail? files? background jobs? personal data or
a legal peculiarity?) and the agreement. If the repository is private, first
add the GitHub user named on that page as a collaborator with read
permission.

**The automatic check runs immediately**, once, against that tag. It reads
your repository and runs nothing of your code. It checks: repository
readable, tag exists, built from this template, frame files present, Lab
renamed to the name you entered, no `.env` file, no AI or mail provider
packages, the **Not tested** section of `docs/HANDOVER.md` filled, CI green
on that commit. If anything fails, nothing is submitted: the page lists every
failed point with what to do. Fix it, push a new tag, submit again.

What happens after a passed check, and what you see on the same page:

1. **Received.** Beyondles clones the tag into its own organisation
   (`beyondles-ai/<name>`) and runs the checks and tests on its own CI.
2. **In review.** A Beyondles developer reviews the code against the frame
   checklist. Findings come back to you as a list; you fix them in your
   repository and submit a new tag.
3. **On staging.** The Lab runs at `https://<name>-staging.beyondles.ai`
   behind the Beyondles team login. You get two test accounts and try it
   with real data.
4. **Accepted.** Release to production, Suite tile, platform registration,
   Beyondles HorAIzon tool registration. Beyondles switches the Lab on for your
   organisation.

From "Received" to "Accepted" the copy in `beyondles-ai/<name>` is the one
that is reviewed and deployed. Further changes go the same way: a new tag in
your repository, a new submission. Beyondles never pushes into your
repository and you never push into Beyondles'.

## 5. What Beyondles decides, not the template

- Whether the Lab is accepted at all (purpose, overlap with existing Labs,
  legal fit).
- Hosting costs and the price of the Lab for its users.
- Secrets, keys, domains, tunnels, server accounts.
- The release click to production.
