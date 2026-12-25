'use client';

/**
 * The owner names of one page of a list, in one call. The names are an extra: if
 * they cannot be loaded, the list stands there without them and nothing is said.
 */
import { useEffect, useRef, useState } from 'react';
import type { AccessEndpoint } from './endpoint';
import type { AccessThingRef, OwnerLabels } from './types';

/** The route takes at most this many things in one call. */
const PER_CALL = 100;

export function ownerKey(thing: AccessThingRef): string {
  return `${thing.type}/${thing.id}`;
}

/**
 * Things that are added later are asked for on their own. A name that changed is
 * read again when the list is mounted again.
 */
export function useOwnerLabels(
  endpoint: Pick<AccessEndpoint, 'labels'>,
  things: readonly AccessThingRef[]
): OwnerLabels {
  const [owners, setOwners] = useState<OwnerLabels>({});
  const asked = useRef(new Set<string>());
  const alive = useRef(true);
  const latest = useRef({ endpoint, things });
  useEffect(() => {
    latest.current = { endpoint, things };
  });

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const page = things.map(ownerKey).join('\n');
  useEffect(() => {
    const fresh: AccessThingRef[] = [];
    for (const thing of latest.current.things) {
      if (asked.current.has(ownerKey(thing))) continue;
      asked.current.add(ownerKey(thing));
      fresh.push(thing);
    }
    for (let start = 0; start < fresh.length; start += PER_CALL) {
      const part = fresh.slice(start, start + PER_CALL);
      latest.current.endpoint.labels(part).then(
        (found) => {
          if (alive.current) setOwners((known) => ({ ...known, ...found }));
        },
        () => {
          // Asked again with the next change of the list.
          for (const thing of part) asked.current.delete(ownerKey(thing));
        }
      );
    }
  }, [page]);

  return owners;
}
