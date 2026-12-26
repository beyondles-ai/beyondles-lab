'use client';

/** The one button "Access" with its dialog. Also stands inside forms. */
import type { JSX } from 'react';
import { useState } from 'react';
import { Users } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/share-primitives/Button';
import { AccessDialog, type AccessDialogProps } from './AccessDialog';

export type AccessButtonProps = Omit<AccessDialogProps, 'open' | 'onOpenChange'>;

export function AccessButton(props: AccessButtonProps): JSX.Element {
  const t = useTranslations('share');
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="button" variant="secondary" size="sm" onClick={() => setOpen(true)}>
        <Users className="h-4 w-4" aria-hidden="true" />
        {t('access.button')}
      </Button>
      <AccessDialog {...props} open={open} onOpenChange={setOpen} />
    </>
  );
}
