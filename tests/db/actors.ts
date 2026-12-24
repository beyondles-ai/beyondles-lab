import { randomUUID } from "node:crypto";

import type { Client } from "pg";

import type { Actor } from "@/lib/actor";
import {
  accessKeysOf,
  type StoredLevel,
} from "@/lib/platform-client/core/access-list";
import {
  apiKeyAccessContext,
  companyKeyCaller,
  personCaller,
  workerAccessContext,
  type AccessContext,
} from "@/lib/platform/access";
import { ALL_SCOPES } from "@/lib/scopes";

import type { SeededOrg } from "./seed";

/** People and keys for the database tests, built by the same functions the doors use. */
export interface Who {
  userId: string;
  mode?: "session" | "key" | "token";
  /** Organisation admin and admin of this Lab. */
  admin?: boolean;
  teams?: string[];
  managedTeams?: string[];
}

export function contextOf(organisationId: string, who: Who): AccessContext {
  return {
    ...apiKeyAccessContext({ organisationId, createdByUserId: who.userId }),
    source:
      who.mode === undefined || who.mode === "session" ? "platform" : "api-key",
    orgRole: who.admin ? "admin" : "member",
    productRole: who.admin ? "product_admin" : "user",
    collections: [
      ...(who.teams ?? []).map((id) => ({ id, name: id, isOwner: false })),
      ...(who.managedTeams ?? []).map((id) => ({
        id,
        name: id,
        isOwner: true,
        role: "manager" as const,
      })),
    ],
  };
}

export async function actorOf(
  organisationId: string,
  who: Who,
): Promise<Actor> {
  const access = contextOf(organisationId, who);
  const mode = who.mode ?? "session";
  return {
    door: mode === "session" ? "ui" : mode === "key" ? "api-key" : "on-behalf",
    organisationId,
    access,
    caller: await personCaller(access, { mode }),
    personUserId: who.userId,
    sessionToken: mode === "session" ? "suite-session-token" : null,
    scopes: [...ALL_SCOPES],
    credentialId: "test",
    callingProduct: null,
    agentLevel: null,
  };
}

/** A WORKER key of this Lab. */
export function companyKeyActor(
  organisationId: string,
  id: string = randomUUID(),
): Actor {
  return {
    door: "worker",
    organisationId,
    access: workerAccessContext(organisationId),
    caller: companyKeyCaller({ id, organisationId, scopes: [...ALL_SCOPES] }),
    personUserId: null,
    sessionToken: null,
    scopes: [...ALL_SCOPES],
    credentialId: id,
    callingProduct: null,
    agentLevel: null,
  };
}

export interface ThingSeed {
  /** Given: a section of that note. */
  noteId?: string;
  title?: string;
  ownerUserId?: string | null;
  managedBy?: string | null;
  /** Sections only. Default: true without an owner of its own. */
  inherits?: boolean;
  entries?: [principal: string, level: StoredLevel][];
  createdAt?: Date;
  deletedAt?: Date;
  deletedBy?: string;
  purgeAfter?: Date;
  lockedAt?: Date;
}

/** A note or a section with its list, the derived keys computed as the shared package does. */
export async function seedThing(
  client: Client,
  org: SeededOrg,
  seed: ThingSeed = {},
): Promise<string> {
  const id = randomUUID();
  const type = seed.noteId === undefined ? "note" : "note_section";
  const ownerUserId = seed.ownerUserId ?? null;
  const managedBy = seed.managedBy ?? null;
  const entries = (seed.entries ?? []).map(([principal, level]) => ({
    principal,
    level,
  }));
  const row: Record<string, unknown> = {
    id,
    organisationId: org.id,
    title: seed.title ?? "A title",
    body: "A body",
    ownerUserId,
    managedBy,
    createdBy: ownerUserId,
    inherits:
      type === "note"
        ? false
        : (seed.inherits ?? (ownerUserId === null && managedBy === null)),
    accessKeys: accessKeysOf({
      ownerUserId,
      managedBy,
      entries: entries as never,
    }),
    firstSharedAt: entries.length > 0 ? new Date() : null,
    createdAt: seed.createdAt ?? new Date(),
    updatedAt: new Date(),
    deletedAt: seed.deletedAt ?? null,
    deletedBy: seed.deletedBy ?? null,
    purgeAfter: seed.purgeAfter ?? null,
    lockedAt: seed.lockedAt ?? null,
    ...(seed.noteId === undefined ? {} : { noteId: seed.noteId }),
  };
  const columns = Object.keys(row);
  await client.query(
    `INSERT INTO ${type}s (${columns.map((name) => `"${name}"`).join(", ")}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")})`,
    Object.values(row),
  );
  for (const { principal, level } of entries) {
    await client.query(
      `INSERT INTO access_entries (organisation_id, object_type, object_id, principal, level, granted_by) VALUES ($1, $2, $3, $4, $5, $6)`,
      [org.id, type, id, principal, level, ownerUserId],
    );
  }
  return id;
}
