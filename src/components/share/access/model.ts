/**
 * The decisions of the access dialog that need no screen. Pure, so they can be
 * read and tested on their own. Texts are named by their key in the `share`
 * namespace; the key test of this package reads every `'access.…'` string here.
 */
import { AccessError } from './endpoint';
import type {
  AccessConsentView,
  AccessPart,
  AccessPatch,
  AccessState,
  AccessWarning,
  EffectiveLevel,
  FullAccessState,
  SlotChoice,
  StoredLevel,
} from './types';

export function isFull(state: AccessState | null): state is FullAccessState {
  return state !== null && (state.myLevel === 'change' || state.myLevel === 'owner');
}

/** Things that are worked with rather than read. */
const WORKED_WITH = ['agent', 'capability', 'connection', 'skill'];

export function isWorkedWith(type: string): boolean {
  return WORKED_WITH.includes(type);
}

/** The level a new person starts with. Never `change`. */
export function preselectedLevel(type: string, offered: readonly StoredLevel[]): StoredLevel {
  return isWorkedWith(type) && offered.includes('use') ? 'use' : 'see';
}

export function levelKey(level: EffectiveLevel): string {
  if (level === 'see') return 'access.level.see';
  if (level === 'use') return 'access.level.use';
  if (level === 'change') return 'access.level.change';
  return 'access.owner';
}

/** One sentence under the level select: what this level means on this kind of thing. */
export function hintKey(type: string, level: StoredLevel): string | null {
  if (level === 'change') return 'access.hint.change';
  if (level === 'see') return type === 'agent' ? 'access.hint.agent.see' : 'access.hint.see';
  if (type === 'agent') return 'access.hint.agent.use';
  if (type === 'capability') return 'access.hint.capability.use';
  if (type === 'connection') return 'access.hint.connection.use';
  return null;
}

/**
 * How a warning is named in `confirm`: `<product>/<type>/<id>`, and the kind for
 * a warning that is not about one thing.
 */
export function confirmRef(warning: Pick<AccessWarning, 'kind' | 'ref'>): string {
  const ref = warning.ref;
  return ref ? `${ref.product}/${ref.type}/${ref.id}` : warning.kind;
}

export interface WarningAnswers {
  confirmed: string[];
  slots: Record<string, SlotChoice>;
}

export const NO_ANSWERS: WarningAnswers = { confirmed: [], slots: {} };

/** The slot of a warning that is answered by a choice instead of a tick. */
export function choiceSlot(warning: AccessWarning): string | null {
  return warning.choices && warning.choices.length > 0 && warning.slot ? warning.slot : null;
}

function isAnswered(warning: AccessWarning, answers: WarningAnswers): boolean {
  const slot = choiceSlot(warning);
  return slot ? slot in answers.slots : answers.confirmed.includes(confirmRef(warning));
}

export function allAnswered(warnings: readonly AccessWarning[], answers: WarningAnswers): boolean {
  return warnings.every((warning) => !warning.needsConfirm || isAnswered(warning, answers));
}

/** The answers as members of the patch. Only answers to warnings that are really shown. */
export function answersPatch(
  warnings: readonly AccessWarning[],
  answers: WarningAnswers
): Pick<AccessPatch, 'confirm' | 'slotChoices'> {
  const answered = warnings.filter((warning) => isAnswered(warning, answers));
  const confirm = [
    ...new Set(answered.filter((warning) => warning.needsConfirm).map((warning) => confirmRef(warning))),
  ];
  const slotChoices: Record<string, SlotChoice> = {};
  for (const warning of answered) {
    const slot = choiceSlot(warning);
    if (slot) slotChoices[slot] = answers.slots[slot];
  }
  return {
    ...(confirm.length > 0 ? { confirm } : {}),
    ...(Object.keys(slotChoices).length > 0 ? { slotChoices } : {}),
  };
}

export function mergeWarnings(
  first: readonly AccessWarning[],
  second: readonly AccessWarning[]
): AccessWarning[] {
  const id = (warning: AccessWarning): string =>
    `${warning.kind}|${confirmRef(warning)}|${warning.slot ?? ''}`;
  const known = new Set(first.map(id));
  return [...first, ...second.filter((warning) => !known.has(id(warning)))];
}

/**
 * The patch that takes `patch` back, seen from the list before it. Null when a
 * second click cannot undo it (a new owner, a switched inheritance, an entry of
 * an archived team).
 */
export function inversePatch(
  before: FullAccessState,
  patch: AccessPatch
): Omit<AccessPatch, 'expectedVersion'> | null {
  if (patch.inherits !== undefined || patch.transferTo !== undefined) return null;
  const own = new Map(
    before.entries.filter((entry) => !entry.inheritedFrom).map((entry) => [entry.principal, entry])
  );
  const set: Array<{ principal: string; level: StoredLevel }> = [];
  const remove: string[] = [];
  for (const { principal } of patch.set ?? []) {
    const old = own.get(principal);
    if (old) set.push({ principal, level: old.level });
    else remove.push(principal);
  }
  for (const principal of patch.remove ?? []) {
    const old = own.get(principal);
    if (!old) continue;
    if (old.archived) return null;
    set.push({ principal, level: old.level });
  }
  if (set.length === 0 && remove.length === 0 && patch.public === undefined) return null;
  return {
    ...(set.length > 0 ? { set } : {}),
    ...(remove.length > 0 ? { remove } : {}),
    ...(patch.public !== undefined ? { public: before.public.level } : {}),
  };
}

/**
 * Is this the entry of what the thing lies in? The server names it to the owner. Everybody else
 * learns only that the type has one, and knows the place by its address.
 */
export function isContainer(state: FullAccessState, principal: string): boolean {
  const parent = state.inherits?.parent;
  if (!parent || state.actions.container === undefined) return false;
  if (state.container) return principal === state.container.principal;
  const address = `/${parent.type}/${parent.id}`.toLowerCase();
  return principal.startsWith('thing:') && principal.toLowerCase().endsWith(address);
}

const LEVELS: readonly StoredLevel[] = ['see', 'use', 'change'];

/** The levels the owner can choose for it. */
export function containerLevels(state: FullAccessState): StoredLevel[] {
  const most = state.container ? LEVELS.indexOf(state.container.level) : -1;
  return state.levelsOffered.filter((level) => LEVELS.indexOf(level) <= most);
}

/** Nobody but the owner: no entry, nothing hidden, nobody waiting, not public. */
export function isOnlyOwner(state: FullAccessState): boolean {
  return (
    state.entries.length === 0 &&
    state.hiddenEntries === 0 &&
    state.pending.length === 0 &&
    state.public.level === null
  );
}

export interface RequestAnswer {
  approve: boolean;
  level?: StoredLevel;
  textKey: string;
}

/** The answers to a request: yes as asked, the next smaller yes, no. */
export function requestAnswers(
  level: StoredLevel,
  offered: readonly StoredLevel[]
): RequestAnswer[] {
  const no: RequestAnswer = { approve: false, textKey: 'access.request.no' };
  const onlyView: RequestAnswer = {
    approve: true,
    level: 'see',
    textKey: 'access.request.onlyView',
  };
  if (level === 'see') {
    return [{ approve: true, level: 'see', textKey: 'access.request.yesView' }, no];
  }
  if (level === 'use') {
    return [{ approve: true, level: 'use', textKey: 'access.request.yesUse' }, onlyView, no];
  }
  return [
    { approve: true, level: 'change', textKey: 'access.request.yesChange' },
    offered.includes('use')
      ? { approve: true, level: 'use', textKey: 'access.request.onlyUse' }
      : onlyView,
    no,
  ];
}

/** The thing is not there for this person. The dialog must not tell the two cases apart. */
export function isGone(error: unknown): boolean {
  return (
    error instanceof AccessError &&
    ['NOT_FOUND', 'ACCESS_REQUIRED', 'NOT_AVAILABLE'].includes(error.code)
  );
}

export function codeOf(error: unknown): string {
  return error instanceof AccessError ? error.code : 'NETWORK';
}

/** The warnings of a `409 CONFIRM_REQUIRED`, which the person has to answer. Empty for everything else. */
export function warningsOf(error: unknown): AccessWarning[] {
  const warnings = codeOf(error) === 'CONFIRM_REQUIRED' ? (error as AccessError).details.warnings : null;
  return Array.isArray(warnings) ? (warnings as AccessWarning[]) : [];
}

/**
 * The sentence a product gave for a code of its own, with which it refused what the rule allows. `null`
 * for everything else: what the package says itself keeps its words.
 */
export function refusalText(error: unknown, refusals: Readonly<Record<string, string>> | undefined): string | null {
  if (refusals === undefined || !(error instanceof AccessError) || error.status !== 409) return null;
  if (errorKey(error) !== 'access.error.failed' || !Object.prototype.hasOwnProperty.call(refusals, error.code)) return null;
  return refusals[error.code] || null;
}

/** For whom a consent is, by name. Guests come last and are no name that is missing. */
export function circleNames(
  { circle, guests }: Pick<AccessConsentView, 'circle' | 'guests'>,
  words: { other: string; guests: string }
): { named: string[]; all: string[] } {
  const gap = guests ? circle.indexOf(null) : -1;
  const named = circle.filter((_label, index) => index !== gap).map((label) => label ?? words.other);
  return { named, all: guests ? [...named, words.guests] : named };
}

/**
 * What is sent with the answer to a question. A yes belongs to the question that was on the screen and
 * names it by its mark. A no only closes, whatever is asked by now, and needs none.
 */
export function consentAnswer(
  { id, fingerprint }: Pick<AccessConsentView, 'id' | 'fingerprint'>,
  approve: boolean
): [consentId: string, approve: boolean, fingerprint?: string] {
  return approve && fingerprint !== undefined ? [id, true, fingerprint] : [id, approve];
}

/** Is there a question in this part of the dialog that this person can answer now? */
export function asksIn(state: AccessState, part: AccessPart): boolean {
  if (!isFull(state) || !state.humanPresent) return false;
  return part === 'requests'
    ? state.actions.share && state.requests.length > 0
    : state.myLevel === 'owner' && state.consents.some((consent) => consent.open);
}

/**
 * The limits a question names: a list of names, or `null` for none at all. `undefined`: they are not
 * named, or in a form nobody can read. Then nothing may be claimed, least of all "without limits".
 */
export function limitNames({ limits }: Pick<AccessConsentView, 'limits'>): string[] | null | undefined {
  const names: unknown = limits?.names;
  if (names === null) return null;
  return Array.isArray(names) ? names.map(String) : undefined;
}

/** The entry of `limits.names` that stands for every tool, where accounts are named beside it. */
const ALL_TOOLS = 'tools:all';

/**
 * Is the yes cut down to some of what the thing can do? Then the sentence of the question does not promise
 * all of it. A list that names every tool is not cut down: the sentence never says less than the yes covers.
 */
export function isLimited(consent: Pick<AccessConsentView, 'limits'>): boolean {
  const names = limitNames(consent);
  return Array.isArray(names) && !names.includes(ALL_TOOLS);
}

/**
 * The words of the connection service in `limits.names` (Dev #453): `tools:all`, `account:@name` and
 * `account.new:@name` (added to the connection later). `null` for any other entry, the name of a tool
 * among them: it stays as it is, and none is ever left out.
 */
export function limitWords(entry: string): { key: string; values?: { name: string } } | null {
  if (entry === ALL_TOOLS) return { key: 'access.consent.allTools' };
  const [, kind, name] = /^(account|account\.new):(.*)$/.exec(entry) ?? [];
  if (name === undefined) return null;
  return { key: kind === 'account' ? 'access.consent.account' : 'access.consent.accountNew', values: { name } };
}

/** The sentence for a change that did not go through. */
export function errorKey(error: unknown): string {
  switch (codeOf(error)) {
    case 'NETWORK':
    case 'BAD_ANSWER':
      return 'access.error.network';
    case 'RATE_LIMITED':
    case 'REQUEST_LIMIT':
      return 'access.error.tooMany';
    case 'UNAUTHENTICATED':
      return 'access.error.signedOut';
    case 'HUMAN_ONLY':
      return 'access.error.humanOnly';
    case 'FORBIDDEN':
      return 'access.error.forbidden';
    case 'ORG_SHARING_OFF':
      return 'access.orgOff';
    case 'PRINCIPAL_UNKNOWN':
    case 'PRINCIPAL_NOT_ALLOWED':
      return 'access.error.principal';
    case 'TARGET_NOT_ELIGIBLE':
      return 'access.error.target';
    case 'PART_REFUSES':
      return 'access.error.partRefuses';
    case 'QUESTION_CHANGED':
      return 'access.consent.changed';
    case 'CONSENT_REQUIRED':
      return 'access.error.consentRequired';
    case 'ACCESS_UNAVAILABLE':
    case 'PRINCIPAL_CHECK_UNAVAILABLE':
    case 'CONSENT_CHECK_UNAVAILABLE':
      return 'access.error.unavailable';
    default:
      return 'access.error.failed';
  }
}
