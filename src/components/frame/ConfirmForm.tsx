"use client";

import { type ReactNode, useEffect, useId, useRef, useState } from "react";

import { CONFIRM_FIELD, CONFIRM_VALUE } from "@/lib/confirm";

/**
 * The frame's confirm step before a destructive action (docs/FRAME.md 10.1,
 * block 13): never `window.confirm`, never a Lab's own dialog.
 *
 * It is a plain form. With JavaScript the submit button opens the frame
 * dialog (the shared `by-app-dialog` look); "confirm" sets the hidden field
 * `confirmed=yes` and submits. Without JavaScript the dialog never opens:
 * the form shows a required check box with the same question instead
 * (`<noscript>`), and the box sends `confirmed=yes`. Either way the server
 * action refuses unless `isConfirmed(formData)` (src/lib/confirm.ts) is true,
 * so nothing destructive runs without the person's yes.
 *
 * All texts come from the Lab's messages, in both languages.
 */
export function ConfirmForm({
  action,
  title,
  body,
  triggerLabel,
  confirmLabel,
  cancelLabel,
  children,
  triggerClassName = "by-app-btn by-app-btn-secondary",
  disabled = false,
  triggerTestId,
}: {
  action: (formData: FormData) => void | Promise<void>;
  title: string;
  body: string;
  triggerLabel: string;
  confirmLabel: string;
  cancelLabel: string;
  /** Hidden inputs of the action (ids). */
  children?: ReactNode;
  triggerClassName?: string;
  /** The trigger cannot be pressed (for example while the action is not allowed yet). */
  disabled?: boolean;
  /** `data-testid` of the trigger button, for end-to-end tests. */
  triggerTestId?: string;
}) {
  const [open, setOpen] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const baseId = useId();

  useEffect(() => {
    if (!open) return undefined;
    cancelRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  useEffect(() => {
    if (confirmed) formRef.current?.requestSubmit();
  }, [confirmed]);

  return (
    <form
      ref={formRef}
      action={action}
      onSubmit={(event) => {
        if (disabled) {
          event.preventDefault();
          return;
        }
        if (!confirmed) {
          event.preventDefault();
          setOpen(true);
        }
      }}
    >
      {children}
      {confirmed ? <input type="hidden" name={CONFIRM_FIELD} value={CONFIRM_VALUE} /> : null}
      <noscript>
        <label>
          <input type="checkbox" name={CONFIRM_FIELD} value={CONFIRM_VALUE} required /> {body}
        </label>
      </noscript>
      <button type="submit" className={triggerClassName} disabled={disabled} data-testid={triggerTestId}>
        {triggerLabel}
      </button>
      {open ? (
        <div className="by-app-guard">
          <div
            className="by-app-dialog"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby={`${baseId}-title`}
            aria-describedby={`${baseId}-body`}
          >
            <h2 className="by-app-dialog-title" id={`${baseId}-title`}>
              {title}
            </h2>
            <p className="by-app-dialog-body" id={`${baseId}-body`}>
              {body}
            </p>
            <div className="by-app-dialog-actions">
              <button ref={cancelRef} type="button" className="by-app-btn by-app-btn-secondary" onClick={() => setOpen(false)}>
                {cancelLabel}
              </button>
              <button
                type="button"
                className="by-app-btn by-app-btn-primary"
                onClick={() => {
                  setOpen(false);
                  setConfirmed(true);
                }}
              >
                {confirmLabel}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </form>
  );
}
