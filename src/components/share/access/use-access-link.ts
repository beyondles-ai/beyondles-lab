'use client';

/**
 * Opens the dialog from an address. The notices that ask for a decision lead to the page of the thing with
 * `access=requests` or `access=consent` in the address (`notices.ts` of platform-client writes it).
 *
 * The word gives nothing: the server is asked for the list first, and only somebody who has a question to
 * answer there gets a dialog. For everybody else, and when the list cannot be read, the page stays as it is.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AccessEndpoint } from './endpoint';
import { asksIn } from './model';
import type { AccessPart } from './types';

export interface AccessLinkInput {
  /** the thing the button stands for; `null` while the page does not know it yet */
  thing: { type: string; id: string } | null;
  endpoint: Pick<AccessEndpoint, 'load'>;
  /** the same address the dialog copies: it tells the things of one page apart */
  linkUrl: string;
}

export interface AccessLink {
  /** the part the dialog has to open at, or `null`: nothing to open */
  part: AccessPart | null;
  /** the dialog was closed */
  done(): void;
}

const PARTS: readonly AccessPart[] = ['requests', 'consent'];

const trimmed = (path: string): string => path.replace(/\/+$/, '');

/** The part the address asks for, when the page stands at this link. */
function askedFor(linkUrl: string): AccessPart | null {
  const here = new URL(window.location.href);
  const part = PARTS.find((one) => one === here.searchParams.get('access'));
  if (!part) return null;
  let link: URL;
  try {
    link = new URL(linkUrl, here);
  } catch {
    return null;
  }
  // The origin may differ behind a proxy, and `al` is the proof of whoever copied the link.
  const same =
    trimmed(link.pathname) === trimmed(here.pathname) &&
    [...link.searchParams].every(
      ([name, value]) => name === 'al' || here.searchParams.getAll(name).includes(value)
    ) &&
    (link.hash === '' || link.hash === here.hash);
  return same ? part : null;
}

/** Takes the word out of the address. The rest of it stays letter by letter, and "Back" leads where it did. */
function forget(): void {
  const { pathname, search, hash } = window.location;
  const rest = search
    .slice(1)
    .split('&')
    .filter((pair) => pair.split('=')[0] !== 'access')
    .join('&');
  // Next.js takes no notice of a call that carries its own marks, and would write the old address back at
  // the next refresh. It adds them again by itself.
  const state: unknown = window.history.state;
  const kept: Record<string, unknown> | null =
    typeof state === 'object' && state !== null ? { ...state } : null;
  if (kept) {
    delete kept.__NA;
    delete kept._N;
  }
  window.history.replaceState(kept, '', `${pathname}${rest ? `?${rest}` : ''}${hash}`);
}

export function useAccessLink({ thing, endpoint, linkUrl }: AccessLinkInput): AccessLink {
  const [found, setFound] = useState<{ key: string; part: AccessPart } | null>(null);
  const input = useRef({ endpoint, linkUrl });
  useEffect(() => {
    input.current = { endpoint, linkUrl };
  });

  const type = thing?.type;
  const id = thing?.id;
  const key = `${type}/${id}`;
  useEffect(() => {
    if (type === undefined || id === undefined) return undefined;
    const part = askedFor(input.current.linkUrl);
    if (!part) return undefined;
    let alive = true;
    input.current.endpoint.load({ type, id }).then(
      (state) => {
        // Meanwhile the person may have gone on, or another button of the same thing opened its dialog.
        if (!alive || !asksIn(state, part) || askedFor(input.current.linkUrl) !== part) return;
        forget();
        setFound({ key: `${type}/${id}`, part });
      },
      // The person came for the page and did not ask for the dialog. The button says what is wrong.
      () => undefined
    );
    return () => {
      alive = false;
    };
  }, [type, id]);

  const done = useCallback(() => setFound(null), []);
  return { part: found?.key === key ? found.part : null, done };
}
