# Instructions for AI coding agents

This repository was created from the Beyondles Lab template. The binding
instructions for any AI coding agent (Claude Code, Codex, Cursor, Copilot and
others) are in `CLAUDE.md` at the repository root; `docs/FRAME.md` is the
contract behind them and `docs/BUILDING.md` the human guide from the first
commit to the submission.

Short form:

- Build the product in `src/server/services`, `src/server/schemas`,
  `src/server/actions`, `src/app/(app)`, `src/app/api/v1`, `src/lib/mcp/catalog.ts`,
  `src/server/functions.manifest.ts`, `prisma/`, `messages/`.
- Never change the frame files listed in `CLAUDE.md`, section 1. The one
  allowed edit: a Lab with no internal member event removes the
  notification-types block in `src/instrumentation.ts` together with
  `src/lib/notification-types.ts` and its test (`CLAUDE.md` section 1,
  `docs/FRAME.md` 9.7).
- English code, user text in `messages/de.json` and `messages/en.json`.
  German addresses the reader with the formal "Sie" (never "du", never the
  informal plural "ihr"); `check:frame` block 7b fails otherwise.
  The language comes from the Suite setting via the `NEXT_LOCALE` cookie, default English; no language switcher in the Lab.
- No provider keys or SDKs; AI and mail go through `src/lib/platform/`.
- Pages behind the login sit inside the shared frame (`src/components/app-shell/`,
  generated, never edited); pages only fill the content, light only, colours
  only from the Beyondles names in `src/app/globals.css`, no own "Back to
  Suite" link, no language switch (`docs/FRAME.md`, section 3a).
- A signed-in member is notified ONLY through the shared `notify()`
  (`src/lib/notifications/`), always with a `dedupeKey`, types in
  `src/lib/notification-types.ts`. Never your own mail, ntfy, web push or
  notification table, no notification settings in the Lab: the bell is in the
  frame and the person sets everything in the Suite (`docs/FRAME.md`, 9.7).
- Every function: one service, three doors (screen, REST, MCP), one manifest entry
  with its `area` from `src/lib/areas.ts` (card #495). An area scope
  (`<area>:read`, `<area>:write`) stands in for `read` / `write` in its own
  area only, never for an extra scope; `check:frame` block 32 and the parity
  test fail a function without an area.
- Keys for a person's programs are created in the Beyondles Suite only (card
  #495). The Lab creates WORKER keys only, for its own scheduled jobs; no
  screen, service or script makes a personal key (`check:frame` block 34,
  `docs/FRAME.md` 5.4).
- Every new tenant table: export, deletion plans, retention registry.
- What the customer sees follows `docs/FRAME.md` section 9: no usage figure
  in the Lab (usage is shown only in the Suite), never cost, euro or tokens,
  only released products, mail in the customer's name, erasure inside the
  Lab, no dashes or arrows in texts, every page with all its states.
- AI door calls only from `src/lib/platform/`, `maxTokens` at least 1024, no
  model ids, no own login, no address taken from the request, no staff mail,
  no own access code, bundled fonts, unique migration numbers.
- One strictness: every block of `check:frame` fails, there is no waiver
  list. The rule book with reasons is `docs/FRAME.md`, section 10.
- `npm run check:frame && npm test && npm run build` must be green before "done".
