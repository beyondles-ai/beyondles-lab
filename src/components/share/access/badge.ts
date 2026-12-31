/**
 * Which badge a thing gets: how far it is open, in one word. Pure, so a list
 * route computes it on the server; the access keys never go to the browser.
 */

export type BadgeState = 'only_you' | 'shared' | 'whole_company' | 'public';

/** The fields of a thing the badge needs. An `AccessThing` of `platform-client` fits. */
export interface BadgeThing {
  ownerUserId: string | null;
  managedBy: string | null;
  inherits: boolean;
  parentId: string | null;
  /** `<principal>=<level>`, as stored */
  accessKeys: readonly string[];
}

const KEY = /^(.+)=(?:see|use|change|own)$/;

function isInheriting(thing: BadgeThing): boolean {
  return thing.inherits && thing.parentId !== null;
}

/** A contained thing that no longer follows the list of its parent. */
export function hasOwnAccess(thing: BadgeThing): boolean {
  return !thing.inherits && thing.parentId !== null;
}

function holders(thing: BadgeThing): string[] {
  return [thing.ownerUserId === null ? null : `user:${thing.ownerUserId}`, thing.managedBy].filter(
    (one): one is string => one !== null
  );
}

/**
 * `public` wins, then the whole company, then anybody else. Jobs, runs, keys,
 * capabilities and things do not count: a private lead a capability may write to
 * stays "Only you".
 *
 * For a contained thing that inherits, the list of the parent counts as well.
 * Without the parent nobody knows who else sees it, and "Only you" would be a
 * guess, so that throws.
 */
export function badgeOf(
  thing: BadgeThing,
  publicLevel: 'see' | 'use' | null,
  parent?: BadgeThing | null
): BadgeState {
  if (isInheriting(thing) && !parent) throw new Error('PARENT_NOT_LOADED');
  const above = isInheriting(thing) ? parent : null;
  if (publicLevel !== null) return 'public';

  const own = holders(thing);
  const ignored = own.length > 0 || !above ? own : holders(above);
  const principals = [...thing.accessKeys, ...(above?.accessKeys ?? [])].flatMap((key) => {
    const principal = KEY.exec(key)?.[1];
    return principal && !ignored.includes(principal) ? [principal] : [];
  });
  if (principals.some((one) => one.startsWith('org:'))) return 'whole_company';
  return principals.some((one) => /^(?:user|team|group):/.test(one)) ? 'shared' : 'only_you';
}
