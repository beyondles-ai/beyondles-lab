# How fast the access lists are

Checked on: 2026-12-24

Measured on one Windows machine with Postgres 16 in Docker on the same machine,
database warm, other work running beside it. The budgets are those of the
access contract. The numbers say which way is right and where it ends; a server
gives other milliseconds.

## The result

- **Every budget is met for usual people and usual things.** A list of 50 out
  of 100,000 takes 16 ms (p95) for a person with 30 principals (himself, his
  company, 28 teams), a list of things that follow their parent 20 ms.
- **The way to ask is `listPlan` with its cap of 2,000 ids**, the default of the
  shared package. Every list and every count of this Lab does it. The cap of
  2,000 is decided (contract 24i.1, 24 December 2026) and holds for every Lab;
  nobody sets another one without a new measurement and a new decision.
- **It misses for a person with 200 principals:** 275 ms instead of 150 for a
  list, 962 ms instead of 300 for a count, 471 ms instead of 250 for things that
  follow their parent. Nothing breaks and nothing wrong is shown, it is slow.
- **`levelOf` misses on a thing with 5,000 entries:** 0.7 to 0.8 ms instead of
  0.05. With 20 entries it takes 0.003 ms. It looks at every key of the thing.

## Why a cap of 2,000

Three ways were compared: the filter alone, the short list of ids first
(`listPlan`) with a cap of 500, 2,000 and 5,000, and the filter with only those
keys that occur at all.

- **The filter alone** needs 605 ms for things that follow their parent
  when a person sees 20 of 100,000 (budget 250). Postgres then walks
  through the date index until it has found 50. This is the most common case of
  all, so the filter alone is out.
- **Shortened keys** do not help there either: 360 ms.
- **Cap 500** is too small. A usual person here sees 700 things, runs into the
  cap and pays for both ways (80 ms instead of 20, things that follow their parent).
- **Cap 5,000** gives a usual person nothing over 2,000 and makes the list of the
  extreme person worse: 924 ms instead of 421. It would help
  only his count (786 instead of 1,067), which misses its budget either way.

For the extreme person the filter alone is the fastest list (30 ms). A
later version could skip the short list above a number of principals; that is a
change of the shared package. No way measured here brings his count of notes
under 300 ms.

## What this Lab does

| Measurement                                                                        | mean ms | p95 ms  | budget ms | errors |                                                                                  |
| ---------------------------------------------------------------------------------- | ------- | ------- | --------- | ------ | -------------------------------------------------------------------------------- |
| levelOf, a thing with 20 entries, usual person, 30 principals                      | 0.0025  | 0.0030  | 0.05      | 0      | 20 keys                                                                          |
| levelOf, a thing with 20 entries, extreme person, 200 principals                   | 0.0024  | 0.0032  | 0.05      | 0      | 20 keys                                                                          |
| levelOf, extreme thing with 5,000 entries, usual person, 30 principals **over**    | 0.4977  | 0.6776  | 0.05      | 0      | 5001 keys                                                                        |
| levelOf, extreme thing with 5,000 entries, extreme person, 200 principals **over** | 0.5462  | 0.8022  | 0.05      | 0      | 5001 keys                                                                        |
| listNotes of this Lab, sees 20                                                     | 7.6     | 9.2     | 150       | 0      |                                                                                  |
| countVisibleNotes of this Lab, sees 20                                             | 4.0     | 4.6     | 300       | 0      |                                                                                  |
| listNotes of this Lab, sees almost all                                             | 13.2    | 15.7    | 150       | 0      |                                                                                  |
| countVisibleNotes of this Lab, sees almost all                                     | 40.9    | 43.4    | 300       | 0      |                                                                                  |
| listNotes of this Lab, usual person, 30 principals                                 | 14.8    | 16.0    | 150       | 0      |                                                                                  |
| countVisibleNotes of this Lab, usual person, 30 principals                         | 5.1     | 5.4     | 300       | 0      |                                                                                  |
| listNotes of this Lab, extreme person, 200 principals **over**                     | 261.0   | 274.7   | 150       | 0      |                                                                                  |
| countVisibleNotes of this Lab, extreme person, 200 principals **over**             | 881.0   | 962.3   | 300       | 0      |                                                                                  |
| listNotes of this Lab, member of a team of 500                                     | 9.1     | 10.1    | 150       | 0      |                                                                                  |
| countVisibleNotes of this Lab, member of a team of 500                             | 4.1     | 4.5     | 300       | 0      |                                                                                  |
| listNoteSections of this Lab, sees almost all                                      | 5.5     | 6.2     | 250       | 0      |                                                                                  |
| listNotes of this Lab, 50 persons at once, in one process                          | 96.2    | 107.9   | 500       | 0      |                                                                                  |
| `GET /api/v1/notes`, 50 persons at once, production build over HTTP                | 198.8   | 253.3   | 500       | 0      | 500 calls, 50 keys                                                               |
| GET dialog, 20 entries                                                             | 42.7    | 46.7    | 300       | 0      | 2 calls to the platform                                                          |
| PUT one entry, 20 entries present                                                  | 59.5    | 77.2    | 300       | 0      | 3 calls to the platform                                                          |
| GET dialog, 5,000 entries                                                          | 184.7   | 190.0   | 800       | 0      | 52 calls to the platform                                                         |
| PUT one entry, 5,000 entries present                                               | 537.5   | 700.7   | 800       | 0      | 53 calls to the platform                                                         |
| 1,000 events delivered, one run                                                    | 32,112  | one run | 60,000    | 0      | 1,010 calls to the platform                                                      |
| migration of 100,000 things, rehearsal                                             | 459,352 | one run | 900,000   | 0      | 99,834 lists written, 6,100,000 answers compared for 50 people, none unexplained |
| migration of 100,000 things, final                                                 | 476,240 | one run | 900,000   | 0      | the same                                                                         |

The platform is played and answers every call after 10 ms. A slower platform
makes the dialog and the delivery slower; the lists do not ask it. The 166
things without a list are private notes that belong to nobody: nobody sees
them, and the report of the migration names them.

A migration of this size needs two windows of about eight minutes, and writes
are closed only during the final one. More people cost more: the comparison asks
for every person and every thing.

## Every way that was compared

100,000 notes and 100,000 sections in one organisation. The last column says how
many ids the short list held and which indexes the query used.

| Measurement                                                                           | mean ms | p95 ms | budget ms | errors |                                                                                               |
| ------------------------------------------------------------------------------------- | ------- | ------ | --------- | ------ | --------------------------------------------------------------------------------------------- |
| note, list of 50, sees 20: plain filter                                               | 2.9     | 3.4    | 150       | 0      | Bitmap Index Scan notes_accessKeys_idx                                                        |
| note, list of 50, sees 20: listPlan, cap 500                                          | 6.6     | 7.3    | 150       | 0      | 20 ids; Index Scan notes_pkey                                                                 |
| note, list of 50, sees 20: listPlan, cap 2000                                         | 6.6     | 7.3    | 150       | 0      | 20 ids; Index Scan notes_pkey                                                                 |
| note, list of 50, sees 20: listPlan, cap 5000                                         | 6.8     | 7.6    | 150       | 0      | 20 ids; Index Scan notes_pkey                                                                 |
| note, list of 50, sees 20: shortened keys                                             | 3.6     | 4.6    | 150       | 0      | 1 of 2 principals; Bitmap Index Scan notes_accessKeys_idx                                     |
| note, list of 50, sees almost all: plain filter                                       | 2.6     | 3.0    | 150       | 0      | Index Scan notes_live_idx                                                                     |
| note, list of 50, sees almost all: listPlan, cap 500                                  | 11.8    | 14.8   | 150       | 0      | more than the cap, then the filter; Index Scan notes_live_idx                                 |
| note, list of 50, sees almost all: listPlan, cap 2000                                 | 13.6    | 16.2   | 150       | 0      | more than the cap, then the filter; Index Scan notes_live_idx                                 |
| note, list of 50, sees almost all: listPlan, cap 5000                                 | 14.6    | 20.9   | 150       | 0      | more than the cap, then the filter; Index Scan notes_live_idx                                 |
| note, list of 50, sees almost all: shortened keys                                     | 4.1     | 8.3    | 150       | 0      | 1 of 2 principals; Index Scan notes_live_idx                                                  |
| note, list of 50, usual person, 30 principals: plain filter                           | 12.1    | 13.1   | 150       | 0      | Index Scan notes_live_idx                                                                     |
| note, list of 50, usual person, 30 principals: listPlan, cap 500                      | 21.4    | 25.1   | 150       | 0      | more than the cap, then the filter; Index Scan notes_live_idx                                 |
| note, list of 50, usual person, 30 principals: listPlan, cap 2000                     | 18.0    | 22.5   | 150       | 0      | 700 ids; Index Scan notes_pkey                                                                |
| note, list of 50, usual person, 30 principals: listPlan, cap 5000                     | 19.2    | 24.5   | 150       | 0      | 700 ids; Index Scan notes_pkey                                                                |
| note, list of 50, usual person, 30 principals: shortened keys                         | 18.5    | 24.1   | 150       | 0      | 29 of 30 principals; Index Scan notes_live_idx                                                |
| note, list of 50, extreme person, 200 principals: plain filter                        | 25.7    | 29.5   | 150       | 0      | Index Scan notes_live_idx                                                                     |
| note, list of 50, extreme person, 200 principals: listPlan, cap 500                   | 99.5    | 129.2  | 150       | 0      | more than the cap, then the filter; Index Scan notes_live_idx                                 |
| note, list of 50, extreme person, 200 principals: listPlan, cap 2000 **over**         | 355.1   | 421.3  | 150       | 0      | more than the cap, then the filter; Index Scan notes_live_idx                                 |
| note, list of 50, extreme person, 200 principals: listPlan, cap 5000 **over**         | 809.5   | 924.1  | 150       | 0      | 4950 ids; Index Scan notes_live_idx                                                           |
| note, list of 50, extreme person, 200 principals: shortened keys                      | 29.8    | 35.7   | 150       | 0      | 199 of 200 principals; Index Scan notes_live_idx                                              |
| note, list of 50, member of a team of 500: plain filter                               | 3.3     | 3.6    | 150       | 0      | Bitmap Index Scan notes_accessKeys_idx                                                        |
| note, list of 50, member of a team of 500: listPlan, cap 500                          | 9.6     | 10.7   | 150       | 0      | 125 ids; Index Scan notes_pkey                                                                |
| note, list of 50, member of a team of 500: listPlan, cap 2000                         | 11.1    | 14.4   | 150       | 0      | 125 ids; Index Scan notes_pkey                                                                |
| note, list of 50, member of a team of 500: listPlan, cap 5000                         | 10.7    | 12.2   | 150       | 0      | 125 ids; Index Scan notes_pkey                                                                |
| note, list of 50, member of a team of 500: shortened keys                             | 4.6     | 5.5    | 150       | 0      | 2 of 3 principals; Bitmap Index Scan notes_accessKeys_idx                                     |
| note, count, sees 20: plain filter                                                    | 2.7     | 4.2    | 300       | 0      | Bitmap Index Scan notes_accessKeys_idx                                                        |
| note, count, sees 20: listPlan, cap 500                                               | 4.4     | 5.3    | 300       | 0      | 20 ids; Index Scan notes_pkey                                                                 |
| note, count, sees 20: listPlan, cap 2000                                              | 4.3     | 4.8    | 300       | 0      | 20 ids; Index Scan notes_pkey                                                                 |
| note, count, sees 20: listPlan, cap 5000                                              | 4.2     | 4.5    | 300       | 0      | 20 ids; Index Scan notes_pkey                                                                 |
| note, count, sees 20: shortened keys                                                  | 3.8     | 4.4    | 300       | 0      | 1 of 2 principals; Bitmap Index Scan notes_accessKeys_idx                                     |
| note, count, sees almost all: plain filter                                            | 56.7    | 74.5   | 300       | 0      | Seq Scan notes                                                                                |
| note, count, sees almost all: listPlan, cap 500                                       | 64.2    | 77.7   | 300       | 0      | more than the cap, then the filter; Seq Scan notes                                            |
| note, count, sees almost all: listPlan, cap 2000                                      | 55.0    | 69.3   | 300       | 0      | more than the cap, then the filter; Seq Scan notes                                            |
| note, count, sees almost all: listPlan, cap 5000                                      | 62.6    | 77.4   | 300       | 0      | more than the cap, then the filter; Seq Scan notes                                            |
| note, count, sees almost all: shortened keys                                          | 42.2    | 54.0   | 300       | 0      | 1 of 2 principals; Seq Scan notes                                                             |
| note, count, usual person, 30 principals: plain filter                                | 4.6     | 6.4    | 300       | 0      | Bitmap Index Scan notes_accessKeys_idx                                                        |
| note, count, usual person, 30 principals: listPlan, cap 500                           | 11.5    | 14.0   | 300       | 0      | more than the cap, then the filter; Bitmap Index Scan notes_accessKeys_idx                    |
| note, count, usual person, 30 principals: listPlan, cap 2000                          | 7.1     | 8.8    | 300       | 0      | 700 ids; Index Scan notes_pkey                                                                |
| note, count, usual person, 30 principals: listPlan, cap 5000                          | 6.0     | 7.1    | 300       | 0      | 700 ids; Index Scan notes_pkey                                                                |
| note, count, usual person, 30 principals: shortened keys                              | 5.7     | 7.4    | 300       | 0      | 29 of 30 principals; Bitmap Index Scan notes_accessKeys_idx                                   |
| note, count, extreme person, 200 principals: plain filter **over**                    | 697.4   | 825.8  | 300       | 0      | Seq Scan notes                                                                                |
| note, count, extreme person, 200 principals: listPlan, cap 500 **over**               | 749.5   | 844.9  | 300       | 0      | more than the cap, then the filter; Seq Scan notes                                            |
| note, count, extreme person, 200 principals: listPlan, cap 2000 **over**              | 970.5   | 1067.2 | 300       | 0      | more than the cap, then the filter; Seq Scan notes                                            |
| note, count, extreme person, 200 principals: listPlan, cap 5000 **over**              | 711.6   | 785.5  | 300       | 0      | 4950 ids; Index Scan notes_pkey                                                               |
| note, count, extreme person, 200 principals: shortened keys **over**                  | 685.6   | 743.7  | 300       | 0      | 199 of 200 principals; Seq Scan notes                                                         |
| note, count, member of a team of 500: plain filter                                    | 2.5     | 3.0    | 300       | 0      | Bitmap Index Scan notes_accessKeys_idx                                                        |
| note, count, member of a team of 500: listPlan, cap 500                               | 4.0     | 4.6    | 300       | 0      | 125 ids; Index Scan notes_pkey                                                                |
| note, count, member of a team of 500: listPlan, cap 2000                              | 3.6     | 4.1    | 300       | 0      | 125 ids; Index Scan notes_pkey                                                                |
| note, count, member of a team of 500: listPlan, cap 5000                              | 3.6     | 4.0    | 300       | 0      | 125 ids; Index Scan notes_pkey                                                                |
| note, count, member of a team of 500: shortened keys                                  | 2.9     | 3.4    | 300       | 0      | 2 of 3 principals; Bitmap Index Scan notes_accessKeys_idx                                     |
| note_section, list of 50, sees 20: plain filter **over**                              | 572.9   | 604.6  | 250       | 0      | Index Scan note_sections_live_idx + Index Scan notes_pkey                                     |
| note_section, list of 50, sees 20: listPlan, cap 500                                  | 10.1    | 13.2   | 250       | 0      | 20 ids; Index Scan note_sections_pkey + Index Scan notes_pkey                                 |
| note_section, list of 50, sees 20: listPlan, cap 2000                                 | 10.3    | 11.6   | 250       | 0      | 20 ids; Index Scan note_sections_pkey + Index Scan notes_pkey                                 |
| note_section, list of 50, sees 20: listPlan, cap 5000                                 | 9.2     | 10.8   | 250       | 0      | 20 ids; Index Scan note_sections_pkey + Index Scan notes_pkey                                 |
| note_section, list of 50, sees 20: shortened keys **over**                            | 318.0   | 359.5  | 250       | 0      | 1 of 2 principals; Index Scan note_sections_live_idx + Index Scan notes_pkey                  |
| note_section, list of 50, sees almost all: plain filter                               | 2.8     | 3.5    | 250       | 0      | Index Scan note_sections_live_idx + Index Scan notes_pkey                                     |
| note_section, list of 50, sees almost all: listPlan, cap 500                          | 131.8   | 154.9  | 250       | 0      | more than the cap, then the filter; Index Scan note_sections_live_idx + Index Scan notes_pkey |
| note_section, list of 50, sees almost all: listPlan, cap 2000                         | 133.6   | 163.5  | 250       | 0      | more than the cap, then the filter; Index Scan note_sections_live_idx + Index Scan notes_pkey |
| note_section, list of 50, sees almost all: listPlan, cap 5000                         | 123.4   | 143.6  | 250       | 0      | more than the cap, then the filter; Index Scan note_sections_live_idx + Index Scan notes_pkey |
| note_section, list of 50, sees almost all: shortened keys                             | 4.2     | 5.3    | 250       | 0      | 1 of 2 principals; Index Scan note_sections_live_idx + Index Scan notes_pkey                  |
| note_section, list of 50, usual person, 30 principals: plain filter                   | 51.6    | 69.8   | 250       | 0      | Index Scan note_sections_live_idx + Index Scan notes_pkey                                     |
| note_section, list of 50, usual person, 30 principals: listPlan, cap 500              | 68.5    | 79.9   | 250       | 0      | more than the cap, then the filter; Index Scan note_sections_live_idx + Index Scan notes_pkey |
| note_section, list of 50, usual person, 30 principals: listPlan, cap 2000             | 18.7    | 19.8   | 250       | 0      | 700 ids; Index Scan note_sections_live_idx + Index Scan notes_pkey                            |
| note_section, list of 50, usual person, 30 principals: listPlan, cap 5000             | 18.5    | 19.9   | 250       | 0      | 700 ids; Index Scan note_sections_live_idx + Index Scan notes_pkey                            |
| note_section, list of 50, usual person, 30 principals: shortened keys                 | 56.1    | 81.1   | 250       | 0      | 29 of 30 principals; Index Scan note_sections_live_idx + Index Scan notes_pkey                |
| note_section, list of 50, extreme person, 200 principals: plain filter                | 39.1    | 47.4   | 250       | 0      | Index Scan note_sections_live_idx + Index Scan notes_pkey                                     |
| note_section, list of 50, extreme person, 200 principals: listPlan, cap 500 **over**  | 447.0   | 493.9  | 250       | 0      | more than the cap, then the filter; Index Scan note_sections_live_idx + Index Scan notes_pkey |
| note_section, list of 50, extreme person, 200 principals: listPlan, cap 2000 **over** | 436.9   | 470.7  | 250       | 0      | more than the cap, then the filter; Index Scan note_sections_live_idx + Index Scan notes_pkey |
| note_section, list of 50, extreme person, 200 principals: listPlan, cap 5000 **over** | 416.7   | 452.4  | 250       | 0      | 4950 ids; Index Scan note_sections_live_idx + Index Scan notes_pkey                           |
| note_section, list of 50, extreme person, 200 principals: shortened keys              | 40.2    | 45.8   | 250       | 0      | 199 of 200 principals; Index Scan note_sections_live_idx + Index Scan notes_pkey              |
| note_section, list of 50, member of a team of 500: plain filter                       | 226.2   | 249.0  | 250       | 0      | Index Scan note_sections_live_idx + Index Scan notes_pkey                                     |
| note_section, list of 50, member of a team of 500: listPlan, cap 500                  | 15.1    | 18.1   | 250       | 0      | 125 ids; Index Scan note_sections_pkey + Index Scan notes_pkey                                |
| note_section, list of 50, member of a team of 500: listPlan, cap 2000                 | 16.1    | 20.0   | 250       | 0      | 125 ids; Index Scan note_sections_pkey + Index Scan notes_pkey                                |
| note_section, list of 50, member of a team of 500: listPlan, cap 5000                 | 15.0    | 17.1   | 250       | 0      | 125 ids; Index Scan note_sections_pkey + Index Scan notes_pkey                                |
| note_section, list of 50, member of a team of 500: shortened keys                     | 221.2   | 244.6  | 250       | 0      | 2 of 3 principals; Index Scan note_sections_live_idx + Index Scan notes_pkey                  |
| note_section, count, sees 20: plain filter                                            | 60.5    | 74.8   | 300       | 0      | Seq Scan note_sections + Seq Scan notes                                                       |
| note_section, count, sees 20: listPlan, cap 500                                       | 6.3     | 7.4    | 300       | 0      | 20 ids; Index Scan note_sections_pkey + Index Scan notes_pkey                                 |
| note_section, count, sees 20: listPlan, cap 2000                                      | 6.8     | 8.5    | 300       | 0      | 20 ids; Index Scan note_sections_pkey + Index Scan notes_pkey                                 |
| note_section, count, sees 20: listPlan, cap 5000                                      | 6.2     | 6.9    | 300       | 0      | 20 ids; Index Scan note_sections_pkey + Index Scan notes_pkey                                 |
| note_section, count, sees 20: shortened keys                                          | 57.6    | 79.1   | 300       | 0      | 1 of 2 principals; Seq Scan note_sections + Seq Scan notes                                    |
| note_section, count, sees almost all: plain filter                                    | 54.9    | 60.9   | 300       | 0      | Seq Scan note_sections + Seq Scan notes                                                       |
| note_section, count, sees almost all: listPlan, cap 500                               | 143.7   | 154.1  | 300       | 0      | more than the cap, then the filter; Seq Scan note_sections + Seq Scan notes                   |
| note_section, count, sees almost all: listPlan, cap 2000                              | 162.6   | 186.1  | 300       | 0      | more than the cap, then the filter; Seq Scan note_sections + Seq Scan notes                   |
| note_section, count, sees almost all: listPlan, cap 5000                              | 194.0   | 243.7  | 300       | 0      | more than the cap, then the filter; Seq Scan note_sections + Seq Scan notes                   |
| note_section, count, sees almost all: shortened keys                                  | 58.5    | 70.2   | 300       | 0      | 1 of 2 principals; Seq Scan note_sections + Seq Scan notes                                    |
| note_section, count, usual person, 30 principals: plain filter                        | 93.2    | 103.5  | 300       | 0      | Seq Scan note_sections + Seq Scan notes                                                       |
| note_section, count, usual person, 30 principals: listPlan, cap 500                   | 109.5   | 124.6  | 300       | 0      | more than the cap, then the filter; Seq Scan note_sections + Seq Scan notes                   |
| note_section, count, usual person, 30 principals: listPlan, cap 2000                  | 14.2    | 17.2   | 300       | 0      | 700 ids; Index Scan note_sections_pkey + Index Scan notes_pkey                                |
| note_section, count, usual person, 30 principals: listPlan, cap 5000                  | 14.3    | 15.2   | 300       | 0      | 700 ids; Index Scan note_sections_pkey + Index Scan notes_pkey                                |
| note_section, count, usual person, 30 principals: shortened keys                      | 104.9   | 136.1  | 300       | 0      | 29 of 30 principals; Seq Scan note_sections + Seq Scan notes                                  |
| note_section, count, extreme person, 200 principals: plain filter **over**            | 329.3   | 356.6  | 300       | 0      | Seq Scan note_sections + Seq Scan notes                                                       |
| note_section, count, extreme person, 200 principals: listPlan, cap 500 **over**       | 722.5   | 772.6  | 300       | 0      | more than the cap, then the filter; Seq Scan note_sections + Seq Scan notes                   |
| note_section, count, extreme person, 200 principals: listPlan, cap 2000 **over**      | 690.8   | 758.3  | 300       | 0      | more than the cap, then the filter; Seq Scan note_sections + Seq Scan notes                   |
| note_section, count, extreme person, 200 principals: listPlan, cap 5000 **over**      | 378.5   | 395.0  | 300       | 0      | 4950 ids; Seq Scan notes + Index Scan note_sections_pkey                                      |
| note_section, count, extreme person, 200 principals: shortened keys **over**          | 294.8   | 304.1  | 300       | 0      | 199 of 200 principals; Seq Scan note_sections + Seq Scan notes                                |
| note_section, count, member of a team of 500: plain filter                            | 48.4    | 52.2   | 300       | 0      | Seq Scan note_sections + Seq Scan notes                                                       |
| note_section, count, member of a team of 500: listPlan, cap 500                       | 7.5     | 8.2    | 300       | 0      | 125 ids; Index Scan note_sections_pkey + Index Scan notes_pkey                                |
| note_section, count, member of a team of 500: listPlan, cap 2000                      | 7.5     | 8.1    | 300       | 0      | 125 ids; Index Scan note_sections_pkey + Index Scan notes_pkey                                |
| note_section, count, member of a team of 500: listPlan, cap 5000                      | 8.3     | 9.3    | 300       | 0      | 125 ids; Index Scan note_sections_pkey + Index Scan notes_pkey                                |
| note_section, count, member of a team of 500: shortened keys                          | 51.0    | 54.6   | 300       | 0      | 2 of 3 principals; Seq Scan note_sections + Seq Scan notes                                    |

The second of two runs. The first one gave the same picture, with numbers up to
a third lower.

## Measure again

In a migrated Postgres of its own whose name contains `_h1`; any other name is
refused. The first run fills it.

```
DATABASE_URL=... npx tsx --tsconfig scripts/tsconfig.json tests/perf/run.ts
DATABASE_URL=... npx tsx --tsconfig scripts/tsconfig.json tests/perf/run.ts lists
npm run build && DATABASE_URL=... npx tsx --tsconfig scripts/tsconfig.json tests/perf/crowd-http.ts
```

The parts are `lists`, `crowd`, `dialog`, `outbox` and `migration`; without a
name all run, about 25 minutes. Exit code 1 means that a usual person or a usual
thing misses a budget. CI does not run it: its machines differ too much from day
to day.
