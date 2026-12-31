'use client';

/**
 * The one button "Access" with its dialog. Also stands inside forms. The link of a notice that asks for a
 * decision opens it by itself, see `useAccessLink`.
 */
import type { JSX } from 'react';
import { useState } from 'react';
import { Users } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/share-primitives/Button';
import { AccessDialog, type AccessDialogProps } from './AccessDialog';
import { useAccessLink } from './use-access-link';

export type AccessButtonProps = Omit<AccessDialogProps, 'open' | 'onOpenChange' | 'part'>;

export function AccessButton(props: AccessButtonProps): JSX.Element {
  const t = useTranslations('share');
  const [open, setOpen] = useState(false);
  const link = useAccessLink(props);
  return (
    <>
      <Button type="button" variant="secondary" size="sm" onClick={() => setOpen(true)}>
        <Users className="h-4 w-4" aria-hidden="true" />
        {t('access.button')}
      </Button>
      <AccessDialog
        {...props}
        open={open || link.part !== null}
        part={link.part}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) link.done();
        }}
      />
    </>
  );
}
