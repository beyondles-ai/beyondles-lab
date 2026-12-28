import { afterEach, describe, expect, it, vi } from "vitest";

import { linkToCopyOf } from "@/components/access/access-server";
import { accessOutboxInput } from "@/server/access/outbox";

/**
 * A type whose things are opened in the Beyondles Suite names a full address as
 * its link (contract 24m.8). Both places that hand out the link of a thing take
 * it as it is, and never put the address of this Lab in front of it.
 */
vi.mock("@/lib/access/registry", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/access/registry")>();
  const { defineAccessRegistry } =
    await import("@/lib/platform-client/core/access-list");
  const { note } = real.accessRegistry.types;
  return {
    ...real,
    accessRegistry: defineAccessRegistry({
      ...real.accessRegistry,
      suiteOrigin: "http://all.localhost:8350",
      types: {
        ...real.accessRegistry.types,
        note: {
          ...note,
          link: (id: string) =>
            `http://all.localhost:8350/things/${encodeURIComponent(id)}`,
        },
      },
    }),
  };
});

const ref = {
  type: "note" as const,
  id: "77777777-7777-4777-8777-777777777777",
  organisationId: "11111111-1111-4111-8111-111111111111",
};
const IN_SUITE = `http://all.localhost:8350/things/${ref.id}`;

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("a thing that is opened in the Suite", () => {
  it.each(["http://all.localhost:8390", ""])(
    "has that one address in the message and behind Copy link (address of the Lab: %j)",
    (appUrl) => {
      vi.stubEnv("NEXT_PUBLIC_APP_URL", appUrl);
      // Without a platform key a link carries no proof.
      vi.stubEnv("PLATFORM_API_KEY", "");
      expect(accessOutboxInput().notices?.link(ref)).toBe(IN_SUITE);
      expect(linkToCopyOf(ref)).toBe(IN_SUITE);
    },
  );
});
