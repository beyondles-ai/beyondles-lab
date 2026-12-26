'use client';

/**
 * Picking a thing to work with, for example a connection for an agent. What one
 * may use comes first; the rest is named as far as the reader may know it, with a
 * way to ask.
 */
import type { JSX } from 'react';
import { Lock, Plus } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/share-primitives/Button';
import { Loading, Unavailable } from './AccessParts';
import type { PickerItem, Ref } from './types';
import { useKindName } from './wording';

export interface UsePickerProps {
  items: PickerItem[];
  onPick(ref: Ref): void;
  onRequest(ref: Ref): void;
  onConnectOwn?(): void;
  /** Default `ready`. An empty list while loading or after an error is not "nothing here". */
  phase?: 'loading' | 'error' | 'ready';
  onRetry?(): void;
}

const keyOf = ({ ref }: PickerItem): string => `${ref.product}/${ref.type}/${ref.id}`;

function isUsable(item: PickerItem): boolean {
  return item.level === 'use' || item.level === 'change' || item.level === 'owner';
}

export function UsePicker({
  items,
  onPick,
  onRequest,
  onConnectOwn,
  phase = 'ready',
  onRetry,
}: UsePickerProps): JSX.Element {
  const t = useTranslations('share');
  const nameOfKind = useKindName();

  if (phase === 'loading') return <Loading />;
  if (phase === 'error') return <Unavailable text={t('access.use.unavailable')} onRetry={onRetry} />;

  const usable = items.filter(isUsable);
  const others = items.filter((item) => !isUsable(item));

  /** What the reader may know about something he cannot use. */
  function describe(item: PickerItem): { name: string; note: string | null } {
    const kind = nameOfKind(item.kind);
    if (item.level === 'see') {
      return {
        name: item.title ? t('access.what.titled', { title: item.title }) : kind,
        note: t('access.use.onlyView'),
      };
    }
    return {
      name: item.ownerName
        ? t('access.locked', { kind, owner: item.ownerName })
        : t('access.lockedPlain', { kind }),
      note: null,
    };
  }

  return (
    <div className="space-y-4">
      {usable.length === 0 ? (
        <p className="break-words text-sm text-content-secondary">{t('access.use.empty')}</p>
      ) : (
        <ul className="space-y-2" aria-label={t('access.use.list')}>
          {usable.map((item) => (
            <li key={keyOf(item)}>
              <button
                type="button"
                onClick={() => onPick(item.ref)}
                className="flex min-h-[44px] w-full flex-col justify-center rounded-lg border border-black/10 bg-white px-3 py-2 text-left transition-colors hover:bg-surface-secondary focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
              >
                <span className="break-words text-sm text-content-primary">
                  {item.title ?? nameOfKind(item.kind)}
                </span>
                {!item.mine && item.ownerName && (
                  <span className="break-words text-xs text-content-tertiary">
                    <span className="sr-only">{`${t('access.owner')}: `}</span>
                    <span>{item.ownerName}</span>
                  </span>
                )}
              </button>
            </li>
          ))}
        </ul>
      )}

      {others.length > 0 && (
        <div className="space-y-2">
          <p aria-hidden="true" className="text-sm font-medium text-content-secondary">
            {t('access.use.locked')}
          </p>
          <ul className="space-y-2" aria-label={t('access.use.locked')}>
            {others.map((item) => {
              const { name, note } = describe(item);
              return (
                <li
                  key={keyOf(item)}
                  className="flex flex-col gap-2 rounded-lg border border-black/5 bg-surface-secondary px-3 py-2 min-[760px]:flex-row min-[760px]:items-center"
                >
                  <div className="flex min-w-0 flex-1 items-start gap-2">
                    <Lock
                      className="mt-0.5 h-4 w-4 flex-shrink-0 text-content-tertiary"
                      aria-hidden="true"
                    />
                    <div className="min-w-0">
                      <p className="break-words text-sm text-content-primary">{name}</p>
                      {note && <p className="text-xs text-content-tertiary">{note}</p>}
                    </div>
                  </div>
                  {item.requested ? (
                    <p className="flex-shrink-0 text-xs text-content-secondary">
                      {t('access.use.requested')}
                    </p>
                  ) : (
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      className="min-h-[44px] w-full flex-shrink-0 min-[760px]:min-h-0 min-[760px]:w-auto"
                      onClick={() => onRequest(item.ref)}
                    >
                      <span aria-hidden="true">{t('access.request.access')}</span>
                      <span className="sr-only">
                        {t('access.use.requestNamed', { what: name })}
                      </span>
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {onConnectOwn && (
        <Button
          type="button"
          variant="secondary"
          className="min-h-[44px] w-full min-[760px]:w-auto"
          onClick={onConnectOwn}
        >
          <Plus className="h-4 w-4" aria-hidden="true" />
          {t('access.use.connectOwn')}
        </Button>
      )}
    </div>
  );
}
