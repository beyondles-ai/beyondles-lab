'use client';

/** The page behind a link for somebody without access. Stands inside the frame of the product. */
import type { JSX } from 'react';
import { Lock } from 'lucide-react';
import { Card } from '@/components/ui/share-primitives/Card';
import { useLocked, type LockedProps } from './LockedItem';

export interface LockedPageProps extends LockedProps {
  /** the proof from the address, `?al=`: he came by a copied link */
  al?: string;
  /** `<type>/<id>[@<product>]`, `?via=`: he came from a thing he can see that works with this one */
  via?: string;
}

export function LockedPage({ al, via, ...props }: LockedPageProps): JSX.Element {
  const { sentence, request } = useLocked(props, { al, via });
  return (
    <div className="mx-auto w-full max-w-lg py-8 min-[760px]:py-16">
      <Card variant="elevated" padding="none" className="bg-white">
        <div className="space-y-4 p-6 text-center min-[760px]:p-8">
          <span className="mx-auto flex h-12 w-12 items-center justify-center rounded-lg bg-surface-secondary">
            <Lock className="h-5 w-5 text-content-secondary" aria-hidden="true" />
          </span>
          <h1 className="break-words text-base font-semibold text-content-primary">{sentence}</h1>
          {request}
        </div>
      </Card>
    </div>
  );
}
