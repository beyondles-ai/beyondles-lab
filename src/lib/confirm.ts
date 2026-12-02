/**
 * The server side of the frame's confirm step (src/components/frame/ConfirmForm.tsx,
 * docs/FRAME.md 10.1). A destructive server action starts with
 * `if (!isConfirmed(formData)) return { error: "not_confirmed" };`, so the
 * action runs only after the person's yes, with or without JavaScript.
 */
export const CONFIRM_FIELD = "confirmed";
export const CONFIRM_VALUE = "yes";

export function isConfirmed(formData: FormData): boolean {
  return formData.getAll(CONFIRM_FIELD).some((v) => v === CONFIRM_VALUE);
}
