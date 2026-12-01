/**
 * Small helpers without React.
 *
 * Pure module.
 */

import type { ProductKind, ProductTone } from './types';

/** The sidebar tone of a product kind: white for Labs and services, navy for the main products. */
export function productTone(kind: ProductKind): ProductTone {
  return kind === 'lab' || kind === 'service' ? 'white' : 'navy';
}

/** Joins class names, skipping empty ones. */
export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter((part): part is string => typeof part === 'string' && part !== '').join(' ');
}

/**
 * Up to two letters for an avatar or an organisation chip: the first letter of the first two
 * words ("Vista Travel GmbH" gives "VT"), or the first letter of the fallback (an e-mail).
 */
export function initials(name: string | null | undefined, fallback?: string | null): string {
  const words = (name ?? '')
    .split(/\s+/)
    // Leading ASCII punctuation does not count: "(Test) GmbH" gives "TG".
    .map((word) => word.replace(/^[!-/:-@[-`{-~]+/, ''))
    .filter((word) => word !== '');
  const letters = words
    .slice(0, 2)
    .map((word) => Array.from(word)[0] ?? '')
    .join('');
  if (letters !== '') return letters.toUpperCase();
  const first = Array.from((fallback ?? '').trim())[0];
  return first ? first.toUpperCase() : '?';
}

/** A string usable in an `id` attribute, made from React's `useId` value (which may hold colons). */
export function domId(reactId: string, suffix: string): string {
  return `by-app-${reactId.replace(/[^A-Za-z0-9_-]/g, '')}-${suffix}`;
}

/** The year for the footer. */
export function currentYear(): number {
  return new Date().getFullYear();
}

/**
 * The Suite page for notification settings. It lives at the Suite root, so it is built from the
 * origin of `links.suite`: a Lab may point `links.suite` at the Suite toolbox ("Back to Suite"),
 * and `/toolbox/settings/notifications` does not exist. An unparsable value keeps the older
 * behaviour (the value without trailing slashes plus the path).
 */
export function notificationSettingsHref(suite: string): string {
  const path = '/settings/notifications';
  try {
    const { origin } = new URL(suite);
    if (origin !== 'null') return `${origin}${path}`;
  } catch {
    // fall through
  }
  return `${suite.replace(/\/+$/, '')}${path}`;
}
