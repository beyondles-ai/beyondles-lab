import { defineAreas, type AreaIdOf } from "@/lib/doors/areas";

/**
 * The AREAS of this Lab (card #495): the groups a person sees when choosing
 * what a Beyondles key may do here. Per area a key gets no access, read, or
 * read and write (`<area>:read`, `<area>:write`); the sensitive extras
 * (`notes:delete`) stay separate ticks.
 *
 * Rules (checked by the parity test through `manifestProblems`, and by block
 * 18 of `npm run check:frame`):
 *  - 1 to 15 areas (4 to 15 is the design guide for a real Lab), ids
 *    `^[a-z][a-z0-9_]{1,30}$`, in the order the key screen shows them.
 *  - Titles and descriptions in customer words, English and German, one
 *    sentence each, no file or module names.
 *  - Every function in `src/server/functions.manifest.ts` names one of them
 *    (`area`), and every area has at least one function.
 *  - Collision rule: neither `<area>:read` nor `<area>:write` may already be a
 *    scope name of this Lab. An extra such as `notes:delete` next to the area
 *    `notes` is fine; an extra `reports:read` would block an area `reports`.
 *
 * Replace the example areas with your own when your objects replace the
 * notes. Pure: the key form and tests may load it.
 */
export const AREAS = defineAreas([
  {
    id: "notes",
    title: { en: "Notes", de: "Notizen" },
    description: {
      en: "Read and write notes and their sections, and move them to the trash.",
      de: "Notizen und ihre Abschnitte lesen, schreiben und in den Papierkorb legen.",
    },
  },
  {
    id: "keys",
    title: { en: "Worker keys", de: "Worker-Schlüssel" },
    description: {
      en: "The Lab's own keys for its scheduled jobs. Only product admins manage them in the Lab's settings, never with a key.",
      de: "Die eigenen Schlüssel des Labs für seine geplanten Abläufe. Nur Produkt-Admins verwalten sie in den Einstellungen des Labs, nie mit einem Schlüssel.",
    },
  },
] as const);

export type AreaId = AreaIdOf<typeof AREAS>;
