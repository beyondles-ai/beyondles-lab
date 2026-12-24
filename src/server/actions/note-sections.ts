"use server";

/**
 * The form actions of the note sections: signatures only, for the screens of
 * the next package. The bodies come with the services (plan step 3, package
 * T2). Form fields: `noteId`, `sectionId`, `title`, `body`. Each action
 * returns to `/notes/<noteId>`, with `?error=<code>` when it was refused.
 */

export async function createNoteSectionAction(formData: FormData): Promise<void> {
  void formData;
  throw new Error("NOT_BUILT");
}

export async function updateNoteSectionAction(formData: FormData): Promise<void> {
  void formData;
  throw new Error("NOT_BUILT");
}

export async function deleteNoteSectionAction(formData: FormData): Promise<void> {
  void formData;
  throw new Error("NOT_BUILT");
}
