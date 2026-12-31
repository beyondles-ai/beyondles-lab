# The frame list of release 1

A Lab that moves to the access lists in two releases carries only a small part of the frame in release 1:
the guard of the pause and what it needs. The frame list in `scripts/support/` names the whole frame of
the current template state, so the frame list test is red at the cut of release 1. This folder holds the
frame list for exactly that cut.

The pair is made for one shared commit of `beyondles-shared`: **`30b4e33dee9bc204fa78604b6be8b12040fc844b`**
(copy B). Its digests cover `scripts/support/doors-pins.json`, so it is right for no other one.

## Using it

Only for a Lab whose release 1 goes to `main` alone.

1. At the cut of release 1, copy `frame-manifest.mjs` and `frame-manifest.json` over the two files of the
   same name in the Lab's `scripts/support/`. Change nothing in them.
2. Run `npm run check:frame` and `npx vitest run tests/unit/check-frame --maxWorkers=2`.
3. With release 2, put the pair of the template state that release takes back into `scripts/support/`.

Do not copy this folder's files anywhere else. They are no second list to choose from.

## What the Lab's cut has to hold

Next to the synced folders of the shared commit, these files are taken from the template at
`11adc91` (`node scripts/support/frame-manifest.mjs --list --root <lab> --show <file>` in a checkout of
that commit prints one with the Lab's names):

- `scripts/support/`: `core-profile.mjs`, `doors-pin.mjs`, `doors-pins-generate.mjs`, `doors-pins.json`,
  `driver.mjs`, `lab-extensions.mjs`
- `src/app/api/platform/reassign-owner/route.ts`
- `src/lib/api-errors.ts`, `src/lib/service-errors.ts`
- `src/lib/access/action-guard.ts`, `jobs-wait.ts`, `maintenance.ts`

`.github/workflows/ci.yml` is the template's, pinned at the shared commit; a comment of the Lab's own in it
turns the check red.

Every other frame file is as the template had it before the access lists (`e78c890`), with one
exception: `src/lib/platform/register.ts` is the older one (`da6bd3a`), which the Labs carry.

Not every Lab carries the same older files. Look before the cut (the frame check names each file):

- **Older `src/lib/platform/llm.ts` and `media.ts`** (most Labs on 28 Dec 2026): the pair expects the two
  of `e78c890`. Take them in the cut, each with its unit test (`tests/unit/platform-doors.test.ts`,
  `tests/unit/platform-media-jobs.test.ts`), or have a pair made with the Lab's two files.
- **Newer `register.ts`** (PodcastLab): never go back to the older file. Have a pair made without the line
  that sets it (below).

## Making the pair again

For another shared commit, or for a Lab whose older frame files differ. Only the template writes a frame
list, so this runs in a checkout of the template (Bash, from its root), never in a Lab.

```bash
T="$(mktemp -d)"
mkdir -p "$T/src/lib/access"

BASE=e78c8902c91905321f90dfae55def24f23cefb76  # the template before the access lists
COPY=11adc91                                   # the template on the shared commit above
OLDREG=da6bd3a                                 # register.ts as the Labs carry it
git archive "$BASE" | tar -x -C "$T"
for f in scripts/support/{core-profile.mjs,doors-pin.mjs,doors-pins-generate.mjs,doors-pins.json,driver.mjs,lab-extensions.mjs} \
  src/app/api/platform/reassign-owner/route.ts src/lib/{api-errors,service-errors}.ts \
  src/lib/access/{action-guard,jobs-wait,maintenance}.ts; do
  git show "$COPY:$f" > "$T/$f"
done
git show "$OLDREG:src/lib/platform/register.ts" > "$T/src/lib/platform/register.ts"
cp release-1/frame-manifest.mjs "$T/scripts/support/frame-manifest.mjs"
node "$T/scripts/support/frame-manifest.mjs" --write
cp "$T/scripts/support/frame-manifest.json" release-1/frame-manifest.json
```

- Another shared commit: set `COPY` to a template commit whose `ci.yml` pins it, and name the shared
  commit at the top of this file.
- A Lab's own older file: copy it over the one in `$T` before `--write`, with the Lab's name turned back
  into the template's. A pair made this way is that Lab's alone and does not replace this one.

Never edit a digest by hand.
