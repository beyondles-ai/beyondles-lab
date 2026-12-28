import "server-only";

import { assertWritesOpen } from "@/lib/access/maintenance";
import { db } from "@/lib/db";
import { createApiKeySecret } from "@/lib/api-keys";
import { normaliseKeyScopes, type Scope } from "@/lib/scopes";
import { ServiceError } from "@/lib/service-errors";

/**
 * The WORKER keys of one organisation. The plaintext is returned exactly once.
 *
 * Card #495, part 2 (owner decision 1 Dec 2026): a key for a person's own
 * programs is created in the Beyondles Suite only (`bk_...`, exchanged at the
 * platform). A Lab creates WORKER keys only, for its scheduled jobs and
 * integrations (the template's example: `POST /api/v1/worker/expire-notes`).
 * Older USER keys keep verifying (`requireApiKey`) and keep their rows; they
 * are listed and can be revoked, but no new one is created. Block 34 of
 * `npm run check:frame` holds the rule.
 */

/** Every key of the organisation, older personal keys included (marked on the screen). */
export async function listApiKeys(organisationId: string) {
  return db.apiKey.findMany({
    where: { organisationId },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      name: true,
      kind: true,
      scopes: true,
      createdByUserId: true,
      createdAt: true,
      lastUsedAt: true,
      revokedAt: true,
    },
  });
}

export async function createApiKey(input: {
  organisationId: string;
  name: string;
  /** Only "worker": keys for a person's programs come from the Suite. */
  kind: "worker";
  /** Normalised here: unknown values dropped, nothing usable = read only. */
  scopes: readonly Scope[];
  /**
   * The Suite user id of whoever makes it. Without one nobody can tell later
   * with whom the key has to go (`src/server/access/keys-without-maker.ts`).
   */
  madeBy?: string | null;
}): Promise<{ id: string; plaintext: string }> {
  await assertWritesOpen(input.organisationId);
  // Checked at run time too: an old form or client may still send a personal kind.
  if ((input.kind as string) !== "worker") {
    throw new ServiceError(
      "invalid_request",
      "This Lab creates worker keys only. Keys for your programs are created in the Beyondles Suite.",
    );
  }
  const { plaintext, hash } = createApiKeySecret();
  const row = await db.apiKey.create({
    data: {
      organisationId: input.organisationId,
      name: input.name,
      keyHash: hash,
      kind: "WORKER",
      scopes: normaliseKeyScopes(input.scopes),
      // The maker gives a worker key no right, and no door names him. He is stored so
      // that the key stops with him: `companyKeys` in src/lib/access/registry.ts. In
      // lower case, because the departure compares the id as it stands.
      createdByUserId: input.madeBy?.trim().toLowerCase() || null,
    },
    select: { id: true },
  });
  return { id: row.id, plaintext };
}

/**
 * Revokes a key of this organisation by id, whatever its kind: revoking only
 * ever takes rights away, and an older USER key must stay revocable.
 */
export async function revokeApiKey(organisationId: string, keyId: string): Promise<void> {
  await assertWritesOpen(organisationId);
  // `organisationId` in the where clause: a key of another organisation is
  // simply not found.
  await db.apiKey.updateMany({
    where: { id: keyId, organisationId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}
