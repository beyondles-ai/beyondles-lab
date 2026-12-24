import { LAB_KEY } from "@/lib/lab";
import type { NotifyDefinition } from "@/lib/notifications/core";
import { accessNoticeDefinitions } from "@/lib/platform-client/core/access-list";

/**
 * Every notification type this Lab sends to a signed-in member, in ONE file
 * (docs/FRAME.md 9.7, platform-api docs/notify.md B.3 and B.11.3).
 *
 * How it works: the Lab sends an internal event ("something happened that a
 * member should know") with the shared `notify()` from
 * `@/lib/notifications/core`, naming one of the types below. The person sees it
 * in the bell of the shared frame and sets channels (e-mail, browser push),
 * quiet hours and an extra address in the Suite profile, area "Notifications".
 * The Lab has no notification switches of its own.
 *
 * The list is registered at the platform on every start of the web process
 * (`src/instrumentation.ts`); a send with a type that is not in this list is
 * refused. Rules for the list:
 *
 * - Key `<LAB_KEY>.<area>.<name>`, named after the event, never after changing
 *   text, counts or ids.
 * - New types start bell only: `email: false, webpush: false`. The door refuses
 *   `email: true` unless the type is on its own list of "is an e-mail today"
 *   (platform-api `MAIL_TODAY_TYPES`, a reviewed change there). `webpush` is
 *   always false.
 * - English and German for every label, description and text. German says
 *   "Sie".
 * - Change the list: raise `definitionVersion` by 1 and run
 *   `npm run notifications:hash` to rewrite `definitionHash`.
 *   `tests/unit/notifications.test.ts` fails otherwise.
 * - The nine types of the group "access" (Dev #453: something was shared,
 *   somebody asks for access, ...) come from the shared package, texts
 *   included, and its outbox loop sends them. They stay in every Lab with an
 *   access registry; a new shared version may change them, then the same rule
 *   applies: raise the version, write the hash.
 * - Only INTERNAL events for signed-in members belong here. Anything for
 *   people outside the organisation (guests, signers, subscribers, leads),
 *   system mails and operator alerts do not (docs/FRAME.md 9.7).
 *
 * THE EXAMPLE BELOW is a placeholder that shows the shape; the template sends
 * nothing yet. Replace it with your own types when you build your first event.
 * `npm run check:frame` fails a renamed Lab that still carries the group
 * "example", because a type that nothing sends would show up in every
 * person's settings for no reason. A Lab without any internal member event
 * deletes this file, its registration in `src/instrumentation.ts` and
 * `tests/unit/notification-types.test.ts`; the bell routes and the bell stay.
 */

/** Named constants for the type keys, so a sender never retypes a key. */
export const NOTIFY_TYPE = {
  /** EXAMPLE, see above. Replace with your own events. */
  exampleSample: `${LAB_KEY}.example.sample`,
} as const;

const access = accessNoticeDefinitions(LAB_KEY);

export const NOTIFICATION_TYPES: NotifyDefinition = {
  definitionVersion: 2,
  definitionHash: "b079521488c9152f4e5b60dd9317d92b972523596f83b6117956af78e89cb7a6",
  groups: [{ key: "example", labels: { en: "Example", de: "Beispiel" } }, access.group],
  types: [
    {
      key: NOTIFY_TYPE.exampleSample,
      group: "example",
      labels: { en: "An example event happened", de: "Ein Beispielereignis ist eingetreten" },
      descriptions: {
        en: "Placeholder of the Lab template. Replace it with a real event of your Lab.",
        de: "Platzhalter der Lab-Vorlage. Ersetzen Sie ihn durch ein echtes Ereignis Ihres Labs.",
      },
      importance: "normal",
      defaultChannels: { email: false, webpush: false },
    },
    ...access.types,
  ],
};
