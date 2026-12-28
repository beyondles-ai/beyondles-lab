/**
 * The messages a product sends about its things (SPEC-access-core 18.3, 18.4): who is told, in
 * which words, and who may read the title. `outbox.ts` sends them.
 *
 * Two steps, because the second one may ask other services: `loadNoticeFacts` reads in a
 * transaction, `noticesFor` runs after it. Whether somebody may see the thing is judged now, at
 * sending time, and not when the event happened. No sight, no title and no link.
 *
 * The names of persons are in no text: whoever acted is shown behind the link.
 */
import { ownersOf } from "./audience";
import { asLive, loadConsent } from "./consents";
import { isPersonId, isUuid, loadThing, type LoadedThing } from "./executor";
import { atRest, decodeEntry, levelOf } from "./levels";
import { logCutList, membersReader } from "./members";
import { entriesOfEvent, mayChangeList } from "./patch";
import { parsePrincipal } from "./principals";
import {
  AccessUsageError,
  type AccessConsent,
  type AccessEventAction,
  type AccessNotice,
  type AccessNoticeSources,
  type AccessPlatformClient,
  type AccessRegistry,
  type EventVia,
  type Log,
  type SqlExecutor,
  type StoredLevel,
  type ThingRef,
} from "./types";

/** One row of `access_events`, as far as the deliverer and the messages need it. */
export interface StoredAccessEvent {
  id: string;
  ref: ThingRef;
  action: AccessEventAction;
  actorUserId: string | null;
  via: EventVia | null;
  keyId: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  batchId: string | null;
  createdAt: Date;
}

/** 18.4: a repeated grant to the same person for the same thing is told once. */
const REPEAT_MINUTES = 10;
/** 18.4: one notice carries at most this many persons. */
const PERSONS_PER_NOTICE = 100;
/** 16.6 */
const DECIDERS_MAX = 50;
/** The door takes 120 characters, and every title below needs fewer than 40 of its own. */
const TITLE_CHARACTERS = 80;

const RANK: Readonly<Record<StoredLevel, number>> = { see: 1, use: 2, change: 3 };

/* ------------------------------------------------------------------------------- the words */

interface Words {
  en: string;
  de: string;
}
interface Text {
  title: Words;
  body: Words;
}
interface Subject {
  product: string;
  /** The kind and the name of the thing, or `null` for a person who may not see it. */
  thing: { kind: Words; name: string } | null;
  level: StoredLevel;
}

const MAY: Readonly<Record<StoredLevel, Words>> = {
  see: { en: "You can view it.", de: "Sie können es ansehen." },
  use: { en: "You can use it.", de: "Sie können es nutzen." },
  change: { en: "You can change it.", de: "Sie können es bearbeiten." },
};

/** `Shared with you: Spring` or, without a name, a sentence that names nothing. */
function headed(subject: Subject, named: Words, unnamed: Words): Words {
  if (subject.thing === null) return unnamed;
  return { en: `${named.en}: ${subject.thing.name}`, de: `${named.de}: ${subject.thing.name}` };
}
/** The first sentence, the thing if it may be named, and what follows. */
function told(subject: Subject, first: Words, last: Words | null): Words {
  const { thing } = subject;
  const join = (language: "en" | "de", quoted: string | null): string =>
    [first[language], quoted, last?.[language] ?? null].filter((part) => part !== null).join(" ");
  return {
    en: join("en", thing === null ? null : `${thing.kind.en}: “${thing.name}”.`),
    de: join("de", thing === null ? null : `${thing.kind.de}: „${thing.name}“.`),
  };
}

const TEXTS = {
  shared: (s) => ({
    title: headed(
      s,
      { en: "Shared with you", de: "Für Sie geteilt" },
      { en: "Something was shared with you", de: "Etwas wurde mit Ihnen geteilt" },
    ),
    body: told(
      s,
      { en: `Something was shared with you in ${s.product}.`, de: `In ${s.product} wurde etwas mit Ihnen geteilt.` },
      s.thing === null ? null : MAY[s.level],
    ),
  }),
  removed: (s) =>
    s.thing === null
      ? {
          title: { en: "Your access was removed", de: "Ihr Zugriff wurde entfernt" },
          body: {
            en: `You no longer have access to something in ${s.product}.`,
            de: `Sie haben in ${s.product} auf einen Inhalt keinen Zugriff mehr.`,
          },
        }
      : {
          title: headed(s, { en: "Your access has changed", de: "Ihr Zugriff hat sich geändert" }, { en: "", de: "" }),
          body: told(
            s,
            { en: `Your own access in ${s.product} was removed.`, de: `Ihr eigener Zugriff in ${s.product} wurde entfernt.` },
            {
              en: "You still have access in another way, for example through a team.",
              de: "Sie haben weiterhin Zugriff auf anderem Weg, zum Beispiel über ein Team.",
            },
          ),
        },
  requested: (s) => ({
    title: headed(
      s,
      { en: "Access requested", de: "Zugriff angefragt" },
      { en: "Someone asks for access", de: "Jemand bittet um Zugriff" },
    ),
    body: told(
      s,
      { en: `Someone asks for access in ${s.product}.`, de: `Jemand bittet in ${s.product} um Zugriff.` },
      { en: "You can say yes or no.", de: "Sie können zustimmen oder ablehnen." },
    ),
  }),
  approved: (s) => ({
    title: headed(
      s,
      { en: "Access granted", de: "Zugriff erhalten" },
      { en: "Your request was approved", de: "Ihre Anfrage wurde angenommen" },
    ),
    body: told(
      s,
      { en: `Your request in ${s.product} was approved.`, de: `Ihre Anfrage in ${s.product} wurde angenommen.` },
      s.thing === null ? null : MAY[s.level],
    ),
  }),
  declined: (s) => ({
    title: headed(
      s,
      { en: "Request declined", de: "Anfrage abgelehnt" },
      { en: "Your request was declined", de: "Ihre Anfrage wurde abgelehnt" },
    ),
    body: told(
      s,
      { en: `Your request for access in ${s.product} was declined.`, de: `Ihre Anfrage um Zugriff in ${s.product} wurde abgelehnt.` },
      { en: "You can ask again in seven days.", de: "Sie können in sieben Tagen erneut fragen." },
    ),
  }),
  consentAsked: (s) => ({
    title: headed(
      s,
      { en: "Please agree", de: "Bitte zustimmen" },
      { en: "Your agreement is needed", de: "Ihre Zustimmung wird gebraucht" },
    ),
    body: told(
      s,
      {
        en: `Someone in ${s.product} wants more people to work with something of yours.`,
        de: `Jemand möchte in ${s.product} mehr Personen mit einem Ihrer Inhalte arbeiten lassen.`,
      },
      { en: "You can say yes or no.", de: "Sie können zustimmen oder ablehnen." },
    ),
  }),
  consentGiven: (s) => ({
    title: headed(
      s,
      { en: "The owner agreed", de: "Zustimmung erhalten" },
      { en: "Your question was answered with yes", de: "Ihre Frage wurde mit Ja beantwortet" },
    ),
    body: told(
      s,
      { en: `The owner of something you use in ${s.product} agreed.`, de: `Sie haben die Zustimmung für einen Inhalt in ${s.product} erhalten.` },
      null,
    ),
  }),
  consentDeclined: (s) => ({
    title: headed(
      s,
      { en: "The owner declined", de: "Zustimmung abgelehnt" },
      { en: "Your question was answered with no", de: "Ihre Frage wurde mit Nein beantwortet" },
    ),
    body: told(
      s,
      { en: `The owner of something you use in ${s.product} declined.`, de: `Die Zustimmung für einen Inhalt in ${s.product} wurde abgelehnt.` },
      null,
    ),
  }),
  notShared: (s) => ({
    title: headed(
      s,
      { en: "Not shared", de: "Nicht geteilt" },
      { en: "Something was not shared", de: "Etwas wurde nicht geteilt" },
    ),
    body: told(
      s,
      { en: `You wanted to share something in ${s.product} with more people.`, de: `Sie wollten in ${s.product} etwas mit mehr Personen teilen.` },
      {
        en: "It uses something that belongs to someone else, and that person declined.",
        de: "Es nutzt einen Inhalt einer anderen Person, und diese hat abgelehnt.",
      },
    ),
  }),
  trashed: (s) => ({
    title: headed(
      s,
      { en: "In the trash", de: "Im Papierkorb" },
      { en: "Something of yours is in the trash", de: "Einer Ihrer Inhalte ist im Papierkorb" },
    ),
    body: told(
      s,
      { en: `Someone put something of yours in ${s.product} into the trash.`, de: `Jemand hat in ${s.product} einen Ihrer Inhalte in den Papierkorb gelegt.` },
      { en: "You can bring it back or delete it for good.", de: "Sie können ihn zurückholen oder endgültig löschen." },
    ),
  }),
  nowYours: (s) => ({
    title: headed(
      s,
      { en: "This is yours now", de: "Das gehört jetzt Ihnen" },
      { en: "Something is yours now", de: "Ein Inhalt gehört jetzt Ihnen" },
    ),
    body: told(
      s,
      { en: `Something in ${s.product} was handed over to you.`, de: `In ${s.product} wurde Ihnen ein Inhalt übergeben.` },
      { en: "You decide now who may see and change it.", de: "Sie entscheiden jetzt, wer ihn sehen und bearbeiten darf." },
    ),
  }),
  handedOver: (s) => ({
    title: headed(
      s,
      { en: "Handed over", de: "Übergeben" },
      { en: "Something of yours has a new owner", de: "Ein Inhalt gehört jetzt einer anderen Person" },
    ),
    body: told(
      s,
      {
        en: `Something of yours in ${s.product} belongs to another person now.`,
        de: `Ein Inhalt von Ihnen in ${s.product} gehört jetzt einer anderen Person.`,
      },
      null,
    ),
  }),
  unshared: (s) => ({
    title: headed(
      s,
      { en: "No longer shared with the company", de: "Nicht mehr für alle geteilt" },
      { en: "Something is no longer shared with the company", de: "Ein Inhalt ist nicht mehr für alle geteilt" },
    ),
    body: told(
      s,
      {
        en: `An organisation admin ended the sharing with the whole company in ${s.product}.`,
        de: `Ein Admin der Organisation hat in ${s.product} das Teilen mit dem ganzen Unternehmen beendet.`,
      },
      { en: "It still belongs to you.", de: "Der Inhalt gehört weiterhin Ihnen." },
    ),
  }),
} satisfies Record<string, (subject: Subject) => Text>;

type TextName = keyof typeof TEXTS;

/** The words of 18.4 a product sends, and what the settings page of a person says about them. */
const KINDS = [
  {
    name: "shared",
    importance: "normal",
    labels: { en: "Something is shared with you", de: "Etwas wird mit Ihnen geteilt" },
    descriptions: {
      en: "When someone shares something with you or your team.",
      de: "Wenn jemand etwas mit Ihnen oder Ihrem Team teilt.",
    },
  },
  {
    name: "removed",
    importance: "low",
    labels: { en: "Your access is removed", de: "Ihr Zugriff wird entfernt" },
    descriptions: { en: "When someone removes your own access.", de: "Wenn jemand Ihren eigenen Zugriff entfernt." },
  },
  {
    name: "requested",
    importance: "normal",
    labels: { en: "Someone asks for access", de: "Jemand bittet um Zugriff" },
    descriptions: {
      en: "When someone asks for access and you can decide.",
      de: "Wenn jemand um Zugriff bittet und Sie entscheiden können.",
    },
  },
  {
    name: "request_decided",
    importance: "normal",
    labels: { en: "Your request is decided", de: "Über Ihre Anfrage wurde entschieden" },
    descriptions: {
      en: "When someone says yes or no to your request for access.",
      de: "Wenn jemand Ihre Anfrage um Zugriff annimmt oder ablehnt.",
    },
  },
  {
    name: "consent_asked",
    importance: "normal",
    labels: { en: "Your agreement is needed", de: "Ihre Zustimmung wird gebraucht" },
    descriptions: {
      en: "When more people are to work with something of yours.",
      de: "Wenn mehr Personen mit einem Ihrer Inhalte arbeiten sollen.",
    },
  },
  {
    name: "consent_decided",
    importance: "normal",
    labels: { en: "An owner answered you", de: "Sie haben eine Antwort erhalten" },
    descriptions: {
      en: "When an owner agrees to your question or declines it.",
      de: "Wenn eine Person Ihrer Frage zustimmt oder sie ablehnt.",
    },
  },
  {
    name: "trashed",
    importance: "normal",
    labels: { en: "Something of yours is in the trash", de: "Einer Ihrer Inhalte ist im Papierkorb" },
    descriptions: {
      en: "When someone else puts something of yours into the trash.",
      de: "Wenn jemand anderes einen Ihrer Inhalte in den Papierkorb legt.",
    },
  },
  {
    name: "owner_changed",
    importance: "normal",
    labels: { en: "Something has a new owner", de: "Ein Inhalt gehört einer neuen Person" },
    descriptions: {
      en: "When something is handed over to you or by you.",
      de: "Wenn Ihnen ein Inhalt übergeben wird oder Sie einen übergeben.",
    },
  },
  {
    name: "emergency_unshared",
    importance: "high",
    labels: { en: "An admin ends sharing", de: "Ein Admin beendet das Teilen" },
    descriptions: {
      en: "When an organisation admin ends the sharing of something of yours with the whole company.",
      de: "Wenn ein Admin der Organisation einen Ihrer Inhalte nicht mehr für alle freigibt.",
    },
  },
] as const;

type KindName = (typeof KINDS)[number]["name"];

/** In the form of `NotifyTypeDefinition` and `NotifyGroupDefinition` of the notifications module. */
export interface AccessNoticeDefinitions {
  group: { key: string; labels: Words };
  types: Array<{
    key: string;
    group: string;
    labels: Words;
    descriptions: Words;
    importance: "low" | "normal" | "high";
    defaultChannels: { email: false; webpush: false };
  }>;
}

/** What a product adds to its list of notification types. New types start with the bell alone (18.4). */
export function accessNoticeDefinitions(productKey: string, group = "access"): AccessNoticeDefinitions {
  return {
    group: { key: group, labels: { en: "Sharing and access", de: "Teilen und Zugriff" } },
    types: KINDS.map((kind) => ({
      key: `${productKey}.access.${kind.name}`,
      group,
      labels: { ...kind.labels },
      descriptions: { ...kind.descriptions },
      importance: kind.importance,
      defaultChannels: { email: false, webpush: false },
    })),
  };
}

/* ------------------------------------------------------------------------- what is a message */

/** Entries nobody clicked (10.3, 18.1): the change that caused them has its own message or none. */
const SILENT_REASONS: readonly unknown[] = ["inherited", "owner", "offboarding"];

/** 24m.6: an entry that was stored while the thing was at rest let nobody in and took nothing away. */
const writtenAtRest = ({ after }: Pick<StoredAccessEvent, "after">): boolean => after?.held === true;

/** The person or team an entry was made for or raised for. Groups, companies and machines get no message. */
function sharedWith(event: Pick<StoredAccessEvent, "action" | "before" | "after">): string[] {
  if (event.action !== "access.granted" && event.action !== "access.level_changed") return [];
  if (writtenAtRest(event)) return [];
  return entriesOfEvent(event)
    .filter(({ before, after, reason }) => {
      if (after === null || SILENT_REASONS.includes(reason)) return false;
      return before === null || RANK[after] > RANK[before];
    })
    .map(({ principal }) => principal)
    .filter((principal) => ["user", "team"].includes(parsePrincipal(principal)?.kind ?? ""));
}

function removedPersons(event: StoredAccessEvent): string[] {
  if (event.action !== "access.revoked" || writtenAtRest(event)) return [];
  return entriesOfEvent(event)
    .filter(({ reason }) => !SILENT_REASONS.includes(reason) && reason !== "emergency")
    .map(({ principal }) => parsePrincipal(principal))
    .flatMap((parsed) => (parsed?.kind === "user" && parsed.id !== null ? [parsed.id] : []));
}

/** Does 18.4 name a message for this event? Then the deliverer has the target `notify`. */
export function hasNotice(event: StoredAccessEvent): boolean {
  const after = event.after ?? {};
  switch (event.action) {
    case "access.granted":
    case "access.level_changed":
      return sharedWith(event).length > 0;
    case "access.revoked":
      return removedPersons(event).length > 0 || after.reason === "emergency";
    case "access.requested":
      return isUuid(after.consentId) || isUuid(after.requestId);
    case "access.request_decided":
      return isUuid(after.requestId);
    case "access.consent_given":
      return isUuid(after.consentId);
    case "access.consent_ended":
      return after.reason === "declined";
    case "access.trashed":
      return after.byOwner !== true && after.reason === undefined;
    case "access.owner_changed":
      // A person's case hands over many things at once. The platform tells the successor (18.4).
      return event.via === null || !("svc" in event.via);
    default:
      return false;
  }
}

/* ---------------------------------------------------------------------------------- reading */

export interface NoticeFacts {
  event: StoredAccessEvent;
  loaded: LoadedThing;
  /** Grants of the last ten minutes, and of the same save before this one. */
  earlier: Array<{ principals: string[]; actorUserId: string | null }>;
  /** `access.request_decided`: who had asked. For a grant: whom the same save answered. */
  requester: string | null;
  consent: AccessConsent | null;
}

interface Row {
  action: AccessEventAction;
  actor: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

/** Who asked for this request: the actor of its first event, or else the one person the save let in. */
async function requesterOf(tx: SqlExecutor, event: StoredAccessEvent, requestId: string): Promise<string | null> {
  const key = [event.ref.organisationId, event.ref.type, event.ref.id];
  const asked = await tx.query<{ actor: string | null }>(
    `SELECT actor_user_id::text AS actor FROM access_events
      WHERE organisation_id = $1 AND object_type = $2 AND object_id = $3
        AND action = 'access.requested' AND after->>'requestId' = $4
      ORDER BY created_at LIMIT 1`,
    [...key, requestId],
  );
  if (asked[0]?.actor) return asked[0].actor;
  if (event.batchId === null) return null;
  const granted = await tx.query<Row>(
    `SELECT action, actor_user_id::text AS actor, before, after FROM access_events
      WHERE organisation_id = $1 AND object_type = $2 AND object_id = $3 AND batch_id = $4::text::uuid
        AND action IN ('access.granted', 'access.level_changed')`,
    [...key, event.batchId],
  );
  const persons = granted.flatMap(sharedWith).map((principal) => parsePrincipal(principal));
  return persons.length === 1 && persons[0]?.kind === "user" ? persons[0].id : null;
}

/** Everything the message needs from the database, or `null` when nobody has to be told. */
export async function loadNoticeFacts(
  tx: SqlExecutor,
  registry: AccessRegistry,
  event: StoredAccessEvent,
): Promise<NoticeFacts | null> {
  const { ref } = event;
  if (!hasNotice(event) || !Object.prototype.hasOwnProperty.call(registry.types, ref.type)) return null;
  // Erased meanwhile: there is nothing left to open, to decide or to name.
  const loaded = await loadThing(tx, registry, ref, { title: true });
  if (loaded === null) return null;
  const after = event.after ?? {};
  const facts: NoticeFacts = { event, loaded, earlier: [], requester: null, consent: null };
  const key = [ref.organisationId, ref.type, ref.id];

  if (event.action === "access.granted" || event.action === "access.level_changed") {
    const rows = await tx.query<Row>(
      `SELECT e.action, e.actor_user_id::text AS actor, e.before, e.after
         FROM access_events AS e JOIN access_events AS me ON me.id = $4::text::uuid
        WHERE e.organisation_id = $1 AND e.object_type = $2 AND e.object_id = $3
          AND e.action IN ('access.granted', 'access.level_changed')
          AND e.created_at >= me.created_at - make_interval(mins => ${REPEAT_MINUTES})
          AND (e.created_at, e.id) < (me.created_at, me.id)
          AND (NOT $5::boolean OR e.batch_id IS NOT DISTINCT FROM me.batch_id)`,
      // The first release (24m.6) tells everybody, also about an entry of a moment ago that nobody
      // was told of because the thing went to rest. Within itself it still tells each person once.
      [...key, event.id, after.first === true],
    );
    facts.earlier = rows
      .map((row) => ({ principals: sharedWith(row), actorUserId: row.actor }))
      .filter((row) => row.principals.length > 0);
    if (event.batchId !== null) {
      const answered = await tx.query<{ request: string }>(
        `SELECT after->>'requestId' AS request FROM access_events
          WHERE organisation_id = $1 AND object_type = $2 AND object_id = $3 AND batch_id = $4::text::uuid
            AND action = 'access.request_decided' LIMIT 1`,
        [...key, event.batchId],
      );
      if (answered[0] !== undefined) facts.requester = await requesterOf(tx, event, answered[0].request);
    }
  }
  if (event.action === "access.request_decided") {
    facts.requester = await requesterOf(tx, event, after.requestId as string);
  }
  if (isUuid(after.consentId)) {
    // A long circle is split over several events of one save. The first one speaks for all.
    const first = await tx.query<{ id: string }>(
      `SELECT id::text AS id FROM access_events
        WHERE organisation_id = $1 AND object_type = $2 AND object_id = $3 AND action = $4
          AND after->>'consentId' = $5 AND batch_id IS NOT DISTINCT FROM $6::text::uuid
        ORDER BY created_at, id LIMIT 1`,
      [...key, event.action, after.consentId, event.batchId],
    );
    if (first[0]?.id !== event.id) return null;
    facts.consent = await loadConsent(tx, ref.organisationId, after.consentId);
    if (event.action === "access.consent_given" && facts.consent !== null) {
      // A yes that widened a living consent closed the question beside it, and that row knows who asked.
      const { usedBy, slotOrKind } = facts.consent;
      const asked = await tx.query<{ asker: string | null }>(
        `SELECT q.requested_by::text AS asker FROM access_consents AS q
           JOIN access_events AS me ON me.id = $6::text::uuid AND q.ended_at = me.created_at
          WHERE q.organisation_id = $1 AND q.object_type = $2 AND q.object_id = $3
            AND q.used_by = $4 AND q.slot_or_kind = $5 AND q.end_reason = 'replaced' LIMIT 1`,
        [...key, usedBy, slotOrKind, event.id],
      );
      if (asked[0] !== undefined) facts.consent = { ...facts.consent, requestedBy: asked[0].asker };
    }
  }
  return facts;
}

/* ------------------------------------------------------------------------------- recipients */

function oneLine(text: string): string {
  const line = text.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim();
  if (line.length <= TITLE_CHARACTERS) return line;
  let short = "";
  // By whole characters: half an emoji is no text the door can store.
  for (const character of line) {
    if (short.length + character.length >= TITLE_CHARACTERS) break;
    short += character;
  }
  return `${short}…`;
}

/** The two messages that ask for a decision, and the part of the dialog it is made in. */
const ASKS_IN: Partial<Record<KindName, "requests" | "consent">> = { requested: "requests", consent_asked: "consent" };

/**
 * The address of the page, with the word that makes the dialog open at the question. `useAccessLink` of
 * share-ui reads it. It gives nothing: whoever may not decide sees the page as always.
 */
function linkOf(link: string | null, kind: KindName): string | null {
  const part = ASKS_IN[kind];
  if (link === null || part === undefined) return link;
  const [front = "", ...rest] = link.split("#");
  const between = !front.includes("?") ? "?" : /[?&]$/.test(front) ? "" : "&";
  return [`${front}${between}access=${part}`, ...rest].join("#");
}

/** Persons whose access is looked up side by side. */
const ASKED_AT_ONCE = 10;

interface Told {
  userId: string;
  text: TextName;
}

/** The messages of one event. May ask the product and, through it, the network: no transaction. */
export async function noticesFor(
  registry: AccessRegistry,
  sources: AccessNoticeSources,
  facts: NoticeFacts,
  { platform, log }: { platform: Pick<AccessPlatformClient, "principalMembers">; log: Log },
): Promise<AccessNotice[]> {
  const { event, loaded } = facts;
  const { ref } = event;
  const organisationId = ref.organisationId;
  const after = event.after ?? {};
  const read = membersReader({ registry, platform, ...(sources.membersOf === undefined ? {} : { membersOf: sources.membersOf }) }, organisationId);
  const members = new Map<string, readonly string[]>();
  const membersOf = async (principal: string): Promise<readonly string[]> => {
    const parsed = parsePrincipal(principal);
    // No principal: `user:erased` stands where a person was.
    if (parsed === null) return [];
    if (parsed.kind === "user") return parsed.id === null ? [] : [parsed.id];
    const known = members.get(principal);
    if (known !== undefined) return known;
    const answer = await read(principal);
    if (answer === null) {
      // Waiting would not help: nobody will ever know. The product has to name its own groups.
      log({
        level: "warn",
        code: "ACCESS_MEMBERS_UNKNOWN",
        message: "Nobody knows who is in a group. Nobody in it is told about an access change.",
        detail: { kind: parsed.kind, eventId: event.id },
      });
    } else {
      logCutList(log, principal, answer, "Only who is on it is told about an access change.");
    }
    const userIds = answer?.userIds ?? [];
    members.set(principal, userIds);
    return userIds;
  };
  const owners = (): Promise<string[]> => ownersOf(loaded, membersOf);

  const people = new Map<string, Told>();
  let kind: KindName;
  const tell = (userId: string | null, text: TextName): void => {
    if (userId === null || !isPersonId(userId) || people.has(userId)) return;
    people.set(userId, { userId, text });
  };
  const notTheActor = (): void => {
    if (event.actorUserId !== null) people.delete(event.actorUserId);
  };

  switch (event.action) {
    case "access.granted":
    case "access.level_changed": {
      kind = "shared";
      for (const principal of sharedWith(event)) {
        for (const userId of await membersOf(principal)) tell(userId, "shared");
      }
      notTheActor();
      if (facts.requester !== null) people.delete(facts.requester);
      for (const { principals, actorUserId } of people.size === 0 ? [] : facts.earlier) {
        for (const principal of principals) {
          for (const userId of await membersOf(principal)) if (userId !== actorUserId) people.delete(userId);
        }
      }
      break;
    }
    case "access.revoked":
      if (after.reason === "emergency") {
        kind = "emergency_unshared";
        for (const userId of await owners()) tell(userId, "unshared");
      } else {
        kind = "removed";
        for (const userId of removedPersons(event)) tell(userId, "removed");
        notTheActor();
      }
      break;
    case "access.requested":
      if (after.consentId !== undefined) {
        kind = "consent_asked";
        // Answered or taken back meanwhile: nobody has to do anything any more.
        if (facts.consent === null || facts.consent.givenAt !== null || facts.consent.endedAt !== null) return [];
        for (const userId of await owners()) tell(userId, "consentAsked");
      } else {
        kind = "requested";
        for (const userId of (await owners()).slice(0, DECIDERS_MAX)) tell(userId, "requested");
        // Nobody hears of a question he may not answer (`listChangedBy`).
        const byChange = mayChangeList(registry.types[ref.type] ?? {}, "change");
        for (const key of byChange ? loaded.thing.accessKeys : []) {
          const entry = decodeEntry(key);
          const parsed = entry?.level === "change" ? parsePrincipal(entry.principal) : null;
          if (parsed?.kind === "user" && people.size < DECIDERS_MAX) tell(parsed.id, "requested");
        }
      }
      notTheActor();
      break;
    case "access.request_decided":
      kind = "request_decided";
      tell(facts.requester, after.approve === true ? "approved" : "declined");
      break;
    case "access.consent_given":
    case "access.consent_ended": {
      kind = "consent_decided";
      const waited = typeof after.askedBy === "string";
      const asker = waited ? (after.askedBy as string) : (facts.consent?.requestedBy ?? null);
      tell(asker, waited ? "notShared" : event.action === "access.consent_given" ? "consentGiven" : "consentDeclined");
      notTheActor();
      break;
    }
    case "access.trashed":
      kind = "trashed";
      for (const userId of await owners()) tell(userId, "trashed");
      notTheActor();
      break;
    case "access.owner_changed": {
      kind = "owner_changed";
      const before = event.before ?? {};
      if (typeof after.ownerUserId === "string") tell(after.ownerUserId, "nowYours");
      if (typeof before.ownerUserId === "string") tell(before.ownerUserId, "handedOver");
      break;
    }
    default:
      return [];
  }

  // The owner finds a trashed thing in his trash, so he may read its title there as well.
  const inTrash = kind === "trashed" && loaded.thing.lockedAt === null;
  const thing = inTrash ? asLive(loaded.thing) : loaded.thing;
  const parent = inTrash ? asLive(loaded.parent) : loaded.parent;
  // Only the person as he stands today may say so. Being named on the list is not enough: he may have
  // left, or may have lost the product, and then neither the title nor the link is for him.
  const sees = async ({ userId }: Told): Promise<StoredLevel | null> => {
    const caller = await sources.callerOf(organisationId, userId);
    const level = caller === null ? null : levelOf(thing, organisationId, caller, parent);
    return level === "owner" ? "change" : level;
  };

  const { labels } = registry.types[ref.type] as { labels: Words };
  const name = loaded.title === null ? null : oneLine(loaded.title);
  const groups = new Map<string, { text: TextName; level: StoredLevel | null; userIds: string[] }>();
  const all = [...people.values()];
  const levels: Array<StoredLevel | null> = [];
  for (let from = 0; from < all.length; from += ASKED_AT_ONCE) {
    levels.push(...(await Promise.all(all.slice(from, from + ASKED_AT_ONCE).map(sees))));
  }
  for (const [at, person] of all.entries()) {
    const level = levels[at] ?? null;
    const key = `${person.text}|${level ?? ""}`;
    const group = groups.get(key) ?? { text: person.text, level, userIds: [] };
    group.userIds.push(person.userId);
    groups.set(key, group);
  }
  const link = kind === "trashed" ? null : linkOf(sources.link(ref), kind);
  // At rest a thing exists for its owner and the managers of its place alone (24m.6): not even the
  // sentence that names nothing goes to anybody else. The same for whom a first release did not let in.
  const known = atRest(thing, parent) || after.first === true;
  return [...groups.values()].flatMap(({ text, level, userIds }) => {
    if (known && level === null) return [];
    const named = level === null || name === null || name === "" ? null : { kind: labels, name };
    const words = TEXTS[text]({ product: sources.productName, thing: named, level: level ?? "see" });
    const made: AccessNotice[] = [];
    for (let from = 0; from < userIds.length; from += PERSONS_PER_NOTICE) {
      made.push({
        type: `${registry.productKey}.access.${kind}`,
        organisationId,
        userIds: userIds.slice(from, from + PERSONS_PER_NOTICE),
        eventId: event.id,
        ...words,
        link: level === null ? null : link,
      });
    }
    return made;
  });
}

/* --------------------------------------------------------------------------------- recording */

/** A thing as the platform takes it. An id in any other form it would refuse, and the outbox would send it for ever (24z.16). */
const TYPE_AND_ID = /^[a-z_]{2,40}\/[a-z0-9_-]{1,128}$/;
export const isEventThing = (ref: Pick<ThingRef, "type" | "id">): boolean =>
  typeof ref.id === "string" && TYPE_AND_ID.test(`${ref.type}/${ref.id}`);

/**
 * Asked wherever a row of `access_events` is written (24z.17 d), and before anything is erased outside.
 * It throws, so the change rolls back. The id is not repeated: it may be a name.
 */
export function requireEventThing(ref: Pick<ThingRef, "type" | "id">): void {
  if (isEventThing(ref)) return;
  throw new AccessUsageError(
    "OPERATION_NOT_ALLOWED",
    "The platform takes no such id of a thing (^[a-z0-9_-]{1,128}$), so nothing about it can be changed. Give the thing a new id first.",
  );
}

interface EventToRecord {
  actorUserId: string | null;
  via?: EventVia;
  before?: Record<string, unknown>;
  after: Record<string, unknown>;
  now?: Date;
}

/**
 * One row of `access_events`, for the files of this folder that write one outside of `writeAccess`.
 * Not in the barrel: person, `via` and key have to come from a verified caller.
 */
export async function insertAccessEvent(
  tx: SqlExecutor,
  ref: ThingRef,
  event: Omit<EventToRecord, "via"> & { action: AccessEventAction; via?: EventVia | null; keyId?: string | null },
): Promise<string> {
  requireEventThing(ref);
  const id = crypto.randomUUID() as string;
  await tx.query(
    `INSERT INTO access_events
       (id, organisation_id, object_type, object_id, action, actor_user_id, via, before, after,
        batch_id, created_at, next_attempt_at, key_id)
     VALUES ($1::text::uuid, $2, $3, $4, $5, $6, NULLIF($7::text, 'null')::jsonb, NULLIF($8::text, 'null')::jsonb,
             $9::text::jsonb, $10::text::uuid, $11::timestamptz, $11::timestamptz, $12)
     RETURNING 1`,
    [
      id,
      ref.organisationId,
      ref.type,
      ref.id,
      event.action,
      event.actorUserId,
      JSON.stringify(event.via ?? null),
      JSON.stringify(event.before ?? null),
      JSON.stringify(event.after),
      crypto.randomUUID(),
      event.now ?? new Date(),
      event.keyId ?? null,
    ],
  );
  return id;
}

/**
 * Writes one event that no operation of `writeAccess` writes: a request (16.6), a no to it, a
 * paused agent. Same transaction as what it is about. No titles, no names (16.4).
 */
export async function recordAccessEvent(
  tx: SqlExecutor,
  ref: ThingRef,
  event: EventToRecord & {
    action: Extract<
      AccessEventAction,
      "access.requested" | "access.request_decided" | "access.consent_ended" | "access.paused" | "access.resumed"
    >;
  },
): Promise<string> {
  const { action, actorUserId, via, before, after, now } = event;
  return insertAccessEvent(tx, ref, { action, actorUserId, via, before, after, now });
}

const WORD = /^[a-z_]{2,40}$/;
/** An agent of its own naming: visible characters without `@`, so no address and no name with a blank. */
const AGENT_ID = /^[!-?A-~]{1,128}$/;

/** One of the forms the platform takes, with nothing beside it. */
function isEventVia(value: unknown): value is EventVia {
  if (typeof value !== "object" || value === null) return false;
  const { kind, id, cap, svc } = value as Record<string, unknown>;
  const capability = (one: unknown): boolean => parsePrincipal(`cap:${String(one)}`) !== null;
  switch (Object.keys(value).sort().join()) {
    case "id,kind":
      return kind === "agent" ? typeof id === "string" && AGENT_ID.test(id) : kind === "capability" && capability(id);
    case "cap":
      return capability(cap);
    case "svc":
      return parsePrincipal(`svc:${String(svc)}:00000000-0000-0000-0000-000000000000`) !== null;
    default:
      return false;
  }
}

/**
 * One line for data of people outside (24x.23, 24z.1): somebody read it, or an admin erased it. Same
 * transaction as what it is about. `what` is one word for the kind, like `evidence`, and `count` how
 * many. Never who it was about: everything that could be a name or an address throws, and so does an id
 * with a capital letter, which the platform does not take. No message.
 *
 * The platform has to know the word `access.outsider_data`; until then it takes no such event.
 */
export async function recordOutsiderData(
  tx: SqlExecutor,
  ref: ThingRef,
  event: {
    did: "read" | "erased";
    what: string;
    count: number;
    /** `null` = a job, nobody at all. */
    actorUserId: string | null;
    via?: EventVia;
    now?: Date;
  },
): Promise<string> {
  const { did, what, count, actorUserId, via, now } = event;
  const fits =
    isEventThing(ref) &&
    (did === "read" || did === "erased") &&
    typeof what === "string" &&
    WORD.test(what) &&
    Number.isSafeInteger(count) &&
    count >= 0 &&
    (actorUserId === null || (typeof actorUserId === "string" && isPersonId(actorUserId))) &&
    (via === undefined || isEventVia(via));
  if (!fits) {
    // What was handed in is not repeated: it may be the very name that must not stand anywhere.
    throw new AccessUsageError(
      "OPERATION_NOT_ALLOWED",
      "This line holds read or erased, one word (^[a-z_]{2,40}$), a whole number and ids, and nothing else.",
    );
  }
  return insertAccessEvent(tx, ref, { action: "access.outsider_data", actorUserId, via, after: { did, what, count }, now });
}
