import "server-only";

import { readDoorConfig } from "@/lib/platform/door";
import type { DoorFailure } from "@/lib/platform/llm";

/**
 * The platform's model catalogue: `GET /api/llm/models[?organisationId=]`
 * (platform-api docs/API.md, "GET /api/llm/models"). The one place a Lab
 * reads it (docs/FRAME.md 7c, check 35p), for a model picker or to map a
 * stored model name to a catalogue id. A failure is a result, never an empty
 * catalogue. Prices in the answer are for the Lab's own logic only and are
 * never shown to a customer (section 9). Read only, no cost, retried never:
 * the caller decides when to ask again.
 */

export interface CatalogueModel {
  id: string;
  provider: string | null;
  /** Retired ids this model answers for (the platform's own list). */
  aliases: string[];
  /** Only with `organisationId`: may the organisation use it? */
  allowed?: boolean;
  /** An allow-check code when `allowed` is false. */
  reason?: string;
  /** Every other field of the platform's entry, unchanged. */
  raw: Record<string, unknown>;
}

export type ModelCatalogueResult =
  | { ok: true; models: CatalogueModel[]; mediaModels: CatalogueModel[] }
  | DoorFailure;

const TIMEOUT_MS = 15_000;

function toModel(entry: unknown): CatalogueModel | null {
  if (!entry || typeof entry !== "object") return null;
  const e = entry as Record<string, unknown>;
  if (typeof e.id !== "string" || e.id === "") return null;
  const model: CatalogueModel = {
    id: e.id,
    provider: typeof e.provider === "string" ? e.provider : null,
    aliases: Array.isArray(e.aliases) ? e.aliases.filter((a): a is string => typeof a === "string") : [],
    raw: e,
  };
  if (typeof e.allowed === "boolean") model.allowed = e.allowed;
  if (typeof e.reason === "string") model.reason = e.reason;
  return model;
}

function toModels(list: unknown): CatalogueModel[] {
  return Array.isArray(list) ? list.map(toModel).filter((m): m is CatalogueModel => m !== null) : [];
}

export async function listModels(
  options: { organisationId?: string } = {},
  fetchImpl: typeof fetch = fetch,
): Promise<ModelCatalogueResult> {
  const config = readDoorConfig();
  if (!config) {
    return { ok: false, status: 503, code: "DOOR_NOT_CONFIGURED", message: "The platform door is not configured." };
  }
  const query = options.organisationId ? `?organisationId=${encodeURIComponent(options.organisationId)}` : "";
  let res: Response;
  try {
    res = await fetchImpl(`${config.baseUrl}/api/llm/models${query}`, {
      method: "GET",
      headers: { "X-API-Key": config.apiKey },
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    return { ok: false, status: 0, code: "NETWORK", message: error instanceof Error ? error.message : "network error" };
  }
  const envelope = (await res.json().catch(() => null)) as
    | { success?: boolean; data?: Record<string, unknown>; error?: { code?: string; message?: string } }
    | null;
  if (res.ok && envelope?.success === true && envelope.data && typeof envelope.data === "object") {
    return { ok: true, models: toModels(envelope.data.models), mediaModels: toModels(envelope.data.mediaModels) };
  }
  return {
    ok: false,
    status: res.status,
    code: envelope?.error?.code ?? (res.ok ? "BAD_RESPONSE" : `HTTP_${res.status}`),
    message: envelope?.error?.message ?? `The platform answered HTTP ${res.status}.`,
  };
}

/**
 * A stored model name to a catalogue id, or null (the platform then chooses
 * by use case and level). Order: the id itself, the platform's `aliases`,
 * then the Lab's own table (`LAB_MODEL_ALIASES` in src/lib/model-aliases.ts).
 * Never a guessed id: every target must be in the catalogue given.
 */
export function resolveCatalogueModel(
  name: string,
  models: readonly Pick<CatalogueModel, "id" | "aliases">[],
  labAliases: Readonly<Record<string, string>> = {},
): string | null {
  const wanted = name.trim().toLowerCase();
  if (!wanted) return null;
  const byId = (id: string) => models.find((m) => m.id.toLowerCase() === id.toLowerCase())?.id ?? null;
  const direct = byId(wanted);
  if (direct) return direct;
  const viaPlatform = models.find((m) => m.aliases.some((a) => a.toLowerCase() === wanted));
  if (viaPlatform) return viaPlatform.id;
  const entry = Object.entries(labAliases).find(([from]) => from.toLowerCase() === wanted);
  return entry ? byId(entry[1]) : null;
}
