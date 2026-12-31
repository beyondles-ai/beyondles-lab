"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { z } from "zod";

import { NEW_KEY_COOKIE } from "@/lib/api-keys";
import { normaliseKeyScopes } from "@/lib/scopes";
import { requireAccessOrNull, requireFreshAccessOrNull } from "@/lib/rbac";
import { actionErrorCode } from "@/lib/service-errors";
import { createApiKey, revokeApiKey } from "@/server/services/api-keys";

const createSchema = z.object({
  name: z.string().trim().min(1).max(80),
});

/**
 * While the writes of the organisation are closed the service refuses, and the
 * page says so. Every other error goes on as it is.
 */
async function unlessPaused<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (error) {
    if (actionErrorCode(error) === "maintenance")
      redirect("/settings?error=maintenance");
    throw error;
  }
}

/**
 * Only product admins manage the Lab's WORKER keys. Keys for a person's
 * programs are created in the Beyondles Suite (card #495), so this action
 * creates worker keys only and never reads a kind from the form.
 * Creating one asks the platform NOW, not from its 60 s cache: a key minted
 * from a session whose token the platform already refuses would be younger
 * than the token floor and outlive it.
 * The signed-in person is stored as its maker, so the key stops when he leaves.
 */
export async function createApiKeyAction(formData: FormData): Promise<void> {
  const ctx = await requireFreshAccessOrNull();
  if (!ctx || !ctx.isAdmin) redirect("/kein-zugriff");

  const parsed = createSchema.safeParse({ name: formData.get("name") });
  // Scopes: the ticked boxes; none = read only (`normaliseKeyScopes`).
  const scopes = normaliseKeyScopes(formData.getAll("scopes"));
  if (!parsed.success) redirect("/settings?error=invalid");

  const { plaintext } = await unlessPaused(
    createApiKey({
      organisationId: ctx.organisationId,
      name: parsed.data.name,
      kind: "worker",
      scopes,
      // From the session, never from the form.
      madeBy: ctx.access?.userId,
    }),
  );
  const jar = await cookies();
  jar.set(NEW_KEY_COOKIE, plaintext, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/settings",
    maxAge: 60,
  });
  revalidatePath("/settings");
  redirect("/settings");
}

/** Removes the flash cookie once the person has copied the key. */
export async function dismissNewKeyAction(): Promise<void> {
  const jar = await cookies();
  jar.delete({ name: NEW_KEY_COOKIE, path: "/settings" });
  redirect("/settings");
}

export async function revokeApiKeyAction(formData: FormData): Promise<void> {
  const ctx = await requireAccessOrNull();
  if (!ctx || !ctx.isAdmin) redirect("/kein-zugriff");

  const keyId = String(formData.get("keyId") ?? "");
  if (keyId) await unlessPaused(revokeApiKey(ctx.organisationId, keyId));
  revalidatePath("/settings");
  redirect("/settings");
}
