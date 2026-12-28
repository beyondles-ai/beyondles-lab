/**
 * The access routes of a product (`/api/access`) as functions.
 *
 * No `'use client'` and no state: the object builds addresses, calls `fetch` and
 * reads the answer. Every answer that is not a success throws an `AccessError`
 * with the code of the route, so the dialog can say what happened in the
 * reader's language. The English text of the route is never shown.
 */
import type {
  AccessPatch,
  AccessPreview,
  AccessState,
  AccessThingRef,
  FullAccessState,
  LockedDetails,
  NotAvailable,
  OwnerLabels,
  PeopleResult,
  ReducedAccessState,
  StoppedItem,
  StoredLevel,
  TrashAnswer,
  TrashPage,
} from './types';

/**
 * `NETWORK`: no answer arrived. `BAD_ANSWER`: something answered that is not the
 * route. In both cases nobody knows whether a write was stored.
 */
export class AccessError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(status: number, code: string, details: Record<string, unknown> = {}) {
    super(code);
    this.name = 'AccessError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface RequestInput {
  level: StoredLevel;
  reason?: string;
  /** `<type>/<id>[@<product>]`, the thing the person came from */
  via?: string;
  /** the proof from a copied link */
  al?: string;
}

export interface AccessEndpoint {
  load(thing: AccessThingRef): Promise<AccessState>;
  save(thing: AccessThingRef, patch: AccessPatch): Promise<AccessState>;
  /** Asks what a change would open. Writes nothing. */
  preview(thing: AccessThingRef, patch: AccessPatch): Promise<AccessPreview>;
  /** An empty question is never sent and finds nobody. */
  people(query: string): Promise<PeopleResult[]>;
  requestAccess(
    thing: AccessThingRef,
    input: RequestInput
  ): Promise<{ requestId: string; expiresAt: string }>;
  withdrawRequest(thing: AccessThingRef, requestId: string): Promise<void>;
  remindRequest(thing: AccessThingRef, requestId: string): Promise<void>;
  decideRequest(
    thing: AccessThingRef,
    requestId: string,
    /** `confirm` and `slotChoices` answer the warnings of an earlier `409 CONFIRM_REQUIRED` */
    decision: { approve: boolean; level?: StoredLevel } & Pick<AccessPatch, 'confirm' | 'slotChoices'>
  ): Promise<void>;
  /** `fingerprint` is the one of the question on the screen. The route takes no yes without it. */
  decideConsent(consentId: string, approve: boolean, fingerprint?: string): Promise<void>;
  endConsent(consentId: string): Promise<void>;
  /** Whose things these are, at most 100 in one call. Things the caller may not see are missing. */
  labels(things: readonly AccessThingRef[]): Promise<OwnerLabels>;
  trash(question: { type?: string; cursor?: string | null }): Promise<TrashPage>;
  /** The owner agrees to what a colleague put in the trash: it is deleted for good in 30 days. */
  confirmTrash(thing: AccessThingRef): Promise<TrashAnswer>;
  restore(thing: AccessThingRef): Promise<{ stopped: StoppedItem[] }>;
  /** `confirm`: the person answered the second question, too (things of the whole company). */
  purge(thing: AccessThingRef, confirm?: boolean): Promise<void>;
}

/**
 * The emergency route of an administrator. Not a member of `AccessEndpoint`, so
 * that an endpoint a product wrote itself stays complete without it.
 */
export interface EmergencyEndpoint {
  /**
   * Takes back the share with the whole company. Resolves in the same way whether
   * there was one, there was none, or there is no such thing.
   */
  emergencyUnshare(thing: AccessThingRef): Promise<void>;
}

/**
 * The search for one type of thing: only who can stand on its list, the groups of the product
 * included. Not a member of `AccessEndpoint` either: without it the dialog asks `people`.
 */
export interface TypeSearchEndpoint {
  peopleFor(type: string, query: string): Promise<PeopleResult[]>;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * Reads the body of `GET` and `PUT`. Returns null for anything that is not one.
 *
 * The strict part is `entries`: a full answer without it would be drawn as "only
 * you have access", which is the one wrong thing this dialog must never say.
 */
export function readAccessState(value: unknown): AccessState | null {
  if (!isObject(value) || typeof value.version !== 'number' || typeof value.title !== 'string') {
    return null;
  }
  if (value.myLevel === 'see' || value.myLevel === 'use') {
    // Built field by field: whatever else a faulty route sends never reaches the screen.
    const reduced = value as unknown as ReducedAccessState;
    return {
      version: reduced.version,
      kind: reduced.kind,
      title: reduced.title,
      owner: reduced.owner ?? null,
      managedBy: reduced.managedBy ?? null,
      myLevel: reduced.myLevel,
      myLevelVia: reduced.myLevelVia ?? null,
      humanPresent: reduced.humanPresent === true,
      myRequest: reduced.myRequest ?? null,
    };
  }
  if (value.myLevel !== 'change' && value.myLevel !== 'owner') return null;
  if (!Array.isArray(value.entries) || !isObject(value.actions)) return null;
  const full = value as unknown as FullAccessState;
  return {
    ...full,
    owner: full.owner ?? null,
    managedBy: full.managedBy ?? null,
    myLevelVia: full.myLevelVia ?? null,
    humanPresent: full.humanPresent === true,
    hiddenEntries: full.hiddenEntries ?? 0,
    public: full.public ?? { level: null, offered: false },
    inherits: full.inherits ?? null,
    beyondParent: list(full.beyondParent) as FullAccessState['beyondParent'],
    childrenWithOwnAccess: full.childrenWithOwnAccess ?? 0,
    levelsOffered: Array.isArray(full.levelsOffered) ? full.levelsOffered : ['see', 'change'],
    kindsOffered: Array.isArray(full.kindsOffered) ? full.kindsOffered : undefined,
    orgSharingAllowed: full.orgSharingAllowed === true,
    usedIn: full.usedIn ?? null,
    usedThings: full.usedThings ?? null,
    consents: list(full.consents) as FullAccessState['consents'],
    pending: list(full.pending) as FullAccessState['pending'],
    requests: list(full.requests) as FullAccessState['requests'],
    derived: full.derived ?? null,
  };
}

/**
 * What a refused answer says about a thing the reader may not see. Built field by
 * field: a title a faulty route sends along is dropped here. Null: not a locked
 * thing, so the page shows its ordinary "not found" or its error.
 */
export function lockedOf(error: unknown): LockedDetails | NotAvailable | null {
  if (!(error instanceof AccessError)) return null;
  if (error.code === 'NOT_AVAILABLE') return { notAvailable: true };
  const { kind, ownerName, deciders, myRequest, levelsOffered } = error.details;
  if (error.code !== 'ACCESS_REQUIRED' || !isObject(kind)) return null;
  return {
    kind: { type: String(kind.type), en: String(kind.en), de: String(kind.de) },
    ownerName: typeof ownerName === 'string' ? ownerName : null,
    deciders: list(deciders)
      .filter((name): name is string => typeof name === 'string')
      .slice(0, 3),
    myRequest: isObject(myRequest) ? (myRequest as unknown as LockedDetails['myRequest']) : null,
    ...(Array.isArray(levelsOffered) ? { levelsOffered: levelsOffered as StoredLevel[] } : {}),
  };
}

/** Longer than any route takes. Without an end a lost answer would keep the dialog busy for ever. */
const ANSWER_MS = 20_000;

const CODE_OF_STATUS: Record<number, string> = {
  401: 'UNAUTHENTICATED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  429: 'RATE_LIMITED',
};

export function createAccessEndpoint(
  baseUrl = '/api/access'
): AccessEndpoint & EmergencyEndpoint & TypeSearchEndpoint {
  const base = baseUrl.replace(/\/+$/, '');

  function path(...parts: string[]): string {
    return [base, ...parts.map(encodeURIComponent)].join('/');
  }

  /** One call with an end. Whether a write that ran out of time was stored, nobody knows: `NETWORK`. */
  async function call(method: string, url: string, body?: unknown): Promise<unknown> {
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new AccessError(0, 'NETWORK'));
        stop.abort();
      }, ANSWER_MS);
    });
    try {
      return await Promise.race([exchange(stop.signal, method, url, body), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function exchange(
    signal: AbortSignal,
    method: string,
    url: string,
    body: unknown
  ): Promise<unknown> {
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        cache: 'no-store',
        signal,
        headers: {
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new AccessError(0, 'NETWORK');
    }

    let answer: unknown = null;
    try {
      answer = await response.json();
    } catch {
      // Not JSON: a proxy, a sign-in page, or an answer without a body.
    }

    if (response.ok) {
      if (isObject(answer) && answer.success === true) return answer.data;
      if (response.status === 204) return null;
      throw new AccessError(response.status, 'BAD_ANSWER');
    }
    const error = isObject(answer) && isObject(answer.error) ? answer.error : null;
    const code =
      typeof error?.code === 'string'
        ? error.code
        : (CODE_OF_STATUS[response.status] ?? 'BAD_ANSWER');
    const details = isObject(error?.details) ? { ...error.details } : {};
    if (code === 'VERSION_CONFLICT') details.current = readAccessState(details.current);
    throw new AccessError(response.status, code, details);
  }

  async function state(method: string, url: string, body?: unknown): Promise<AccessState> {
    const read = readAccessState(await call(method, url, body));
    if (!read) throw new AccessError(200, 'BAD_ANSWER');
    return read;
  }

  async function search(query: string, type?: string): Promise<PeopleResult[]> {
    const q = query.trim();
    if (q === '') return [];
    const only = type === undefined ? '' : `&type=${encodeURIComponent(type)}`;
    const data = await call('GET', `${path('people')}?q=${encodeURIComponent(q)}${only}`);
    if (!isObject(data) || !Array.isArray(data.results)) throw new AccessError(200, 'BAD_ANSWER');
    return data.results as PeopleResult[];
  }

  return {
    load: (thing) => state('GET', path(thing.type, thing.id)),
    save: (thing, patch) => state('PUT', path(thing.type, thing.id), patch),

    async preview(thing, patch) {
      const data = await call('POST', path(thing.type, thing.id, 'preview'), patch);
      // Without a readable list of warnings nobody may be told that there are none.
      if (!isObject(data) || !Array.isArray(data.warnings)) {
        throw new AccessError(200, 'BAD_ANSWER');
      }
      return {
        warnings: data.warnings as AccessPreview['warnings'],
        pending: list(data.pending) as AccessPreview['pending'],
      };
    },

    people: (query) => search(query),
    peopleFor: (type, query) => search(query, type),

    async requestAccess(thing, input) {
      const data = await call('POST', path(thing.type, thing.id, 'requests'), input);
      if (!isObject(data) || typeof data.requestId !== 'string') {
        throw new AccessError(200, 'BAD_ANSWER');
      }
      return { requestId: data.requestId, expiresAt: String(data.expiresAt ?? '') };
    },
    async withdrawRequest(thing, requestId) {
      await call('DELETE', path(thing.type, thing.id, 'requests', requestId));
    },
    async remindRequest(thing, requestId) {
      await call('POST', path(thing.type, thing.id, 'requests', requestId, 'remind'), {});
    },
    async decideRequest(thing, requestId, decision) {
      await call('POST', path(thing.type, thing.id, 'requests', requestId, 'decision'), decision);
    },
    async decideConsent(consentId, approve, fingerprint) {
      await call('POST', path('consents', consentId, 'decision'), {
        approve,
        ...(fingerprint === undefined ? {} : { fingerprint }),
      });
    },
    async endConsent(consentId) {
      await call('DELETE', path('consents', consentId));
    },

    async labels(things) {
      const refs = things.map(({ type, id }) => ({ type, id }));
      const data = await call('POST', path('labels'), { refs });
      if (!isObject(data) || !isObject(data.owners)) throw new AccessError(200, 'BAD_ANSWER');
      return data.owners as OwnerLabels;
    },
    async trash({ type, cursor }) {
      const question = new URLSearchParams();
      if (type) question.set('type', type);
      if (cursor) question.set('cursor', cursor);
      const rest = question.toString();
      const data = await call('GET', `${path('trash')}${rest ? `?${rest}` : ''}`);
      // Without a readable list nobody may be told that the trash is empty.
      if (!isObject(data) || !Array.isArray(data.items)) throw new AccessError(200, 'BAD_ANSWER');
      return {
        items: data.items as TrashPage['items'],
        nextCursor: typeof data.nextCursor === 'string' ? data.nextCursor : null,
      };
    },
    async confirmTrash(thing) {
      const data = await call('POST', path(thing.type, thing.id, 'trash'), {});
      const day = isObject(data) ? data.purgeAfter : null;
      return { purgeAfter: typeof day === 'string' && !Number.isNaN(Date.parse(day)) ? day : null };
    },
    async restore(thing) {
      const data = await call('POST', path('trash', thing.type, thing.id, 'restore'), {});
      return {
        stopped: list(isObject(data) ? data.stopped : null).map((one) => ({
          label: isObject(one) && typeof one.label === 'string' ? one.label : null,
        })),
      };
    },
    async purge(thing, confirm = false) {
      await call('POST', path('trash', thing.type, thing.id, 'purge'), confirm ? { confirm } : {});
    },
    async emergencyUnshare(thing) {
      const data = await call('POST', path(thing.type, thing.id, 'emergency-unshare'), {
        organisationWide: true,
      });
      // Only a clear "done" counts: an administrator relies on it.
      if (!isObject(data) || data.done !== true) throw new AccessError(200, 'BAD_ANSWER');
    },
  };
}
