import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

/**
 * Card #495, part 2: the settings action creates WORKER keys only. A form
 * that still sends a personal kind (an old browser tab, a hand-made request)
 * gets a worker key without a person behind it, never a personal key.
 */

const h = vi.hoisted(() => ({
  createApiKey: vi.fn<
    (input: Record<string, unknown>) => Promise<{ id: string; plaintext: string }>
  >(async () => ({ id: "key-1", plaintext: "lab_test" })),
  revokeApiKey: vi.fn<(organisationId: string, keyId: string) => Promise<void>>(
    async () => undefined,
  ),
  cookieSet: vi.fn(),
  session: {
    current: {
      organisationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      userId: "user-1",
      isAdmin: true,
    } as Record<string, unknown> | null,
  },
}));

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ set: h.cookieSet, delete: vi.fn() }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT ${url}`);
  },
}));
vi.mock("@/lib/rbac", () => ({
  requireFreshAccessOrNull: async () => h.session.current,
  requireAccessOrNull: async () => h.session.current,
}));
vi.mock("@/server/services/api-keys", () => ({
  createApiKey: h.createApiKey,
  revokeApiKey: h.revokeApiKey,
}));

import { ServiceError } from "@/lib/service-errors";
import {
  createApiKeyAction,
  revokeApiKeyAction,
} from "@/server/actions/api-keys";

beforeEach(() => {
  h.createApiKey.mockClear();
  h.cookieSet.mockClear();
});

describe("createApiKeyAction", () => {
  it("creates a worker key even when the form asks for a personal kind", async () => {
    const form = new FormData();
    form.set("name", "My script");
    form.set("kind", "user");
    form.append("scopes", "read");
    await expect(createApiKeyAction(form)).rejects.toThrow(
      "REDIRECT /settings",
    );
    expect(h.createApiKey).toHaveBeenCalledTimes(1);
    const input = h.createApiKey.mock.calls[0]![0];
    expect(input).toMatchObject({
      organisationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      name: "My script",
      kind: "worker",
    });
    expect(input).not.toHaveProperty("createdByUserId");
  });

  it("refuses a person who is not a product admin and creates nothing", async () => {
    h.session.current = { ...h.session.current, isAdmin: false };
    const form = new FormData();
    form.set("name", "x");
    await expect(createApiKeyAction(form)).rejects.toThrow(
      "REDIRECT /kein-zugriff",
    );
    expect(h.createApiKey).not.toHaveBeenCalled();
    h.session.current = { ...h.session.current, isAdmin: true };
  });
});

describe("while the writes of the organisation are closed (Dev #453)", () => {
  const form = (values: Record<string, string>) => {
    const data = new FormData();
    for (const [name, value] of Object.entries(values)) data.set(name, value);
    return data;
  };
  const doors = [
    ["createApiKeyAction", h.createApiKey, () => createApiKeyAction(form({ name: "x" }))],
    ["revokeApiKeyAction", h.revokeApiKey, () => revokeApiKeyAction(form({ keyId: "key-1" }))],
  ] as const;

  it.each(doors)("%s leads back to the page that says so, and shows no key", async (_, service, call) => {
    service.mockRejectedValueOnce(new ServiceError("maintenance", "Paused."));
    await expect(call()).rejects.toThrow("REDIRECT /settings?error=maintenance");
    expect(h.cookieSet).not.toHaveBeenCalled();
  });

  it.each(doors)("%s hides no other error behind the pause", async (_, service, call) => {
    service.mockRejectedValueOnce(new Error("no database"));
    await expect(call()).rejects.toThrow("no database");
  });
});
