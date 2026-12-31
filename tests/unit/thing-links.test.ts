import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { linkToCopyOf } from "@/components/access/access-server";
import { accessRegistry, type AccessType } from "@/lib/access/registry";
import {
  addressOf,
  type AccessRegistry,
  type RegisteredType,
} from "@/lib/platform-client/core/access-list";
import { accessOutboxInput } from "@/server/access/outbox";

/**
 * The links of a thing never lead into production from another environment
 * (Dev #453, contract 24z.24 e). The frame builds them on the address of this
 * Lab (NEXT_PUBLIC_APP_URL) and on nothing else: without one there is no link,
 * and no default takes its place.
 */
const ORG = "11111111-1111-4111-8111-111111111111";
const ID = "77777777-7777-4777-8777-777777777777";
const PRODUCTION = /beyondles\.(ai|com)/;

const refs = Object.keys(accessRegistry.types).map((type) => ({
  type: type as AccessType,
  id: ID,
  organisationId: ORG,
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("the address of a thing", () => {
  it("starts on a name under .localhost, in the message and behind Copy link", () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "http://all.localhost:8350");
    vi.stubEnv("NEXT_PUBLIC_PLATFORM_URL", "https://beyondles.ai");
    for (const ref of refs) {
      const told = accessOutboxInput().notices?.link(ref);
      expect(new URL(told ?? "").origin).toBe("http://all.localhost:8350");
      expect(new URL(linkToCopyOf(ref)).origin).toBe(
        "http://all.localhost:8350",
      );
    }
  });

  it.each(["", "   ", "ftp://lab.example", "localhost:3390", "not an address"])(
    "is no link in a message when this Lab has no usable address (%j), and never one into production",
    (address) => {
      vi.stubEnv("NEXT_PUBLIC_APP_URL", address);
      // Even beside the Suite of production: its address is no base for a thing of this Lab.
      vi.stubEnv("NEXT_PUBLIC_PLATFORM_URL", "https://beyondles.ai");
      // Without a platform key a link carries no proof, so the path stands as it is.
      vi.stubEnv("PLATFORM_API_KEY", "");
      for (const ref of refs) {
        expect(accessOutboxInput().notices?.link(ref)).toBeNull();
        const copied = linkToCopyOf(ref);
        expect(copied).toBe(accessRegistry.types[ref.type].link(ref.id));
        expect(copied).not.toMatch(PRODUCTION);
      }
    },
  );

  it("leads to the Suite only on the origin the registry names, a name under .localhost among them", () => {
    const [first] = Object.values(accessRegistry.types);
    const linked = (link: string, suiteOrigin?: string): AccessRegistry => ({
      ...accessRegistry,
      suiteOrigin,
      types: {
        suite_thing: {
          ...first,
          name: "suite_thing",
          link: () => link,
        } as RegisteredType,
      },
    });
    const ref = { type: "suite_thing", id: ID, organisationId: ORG };
    const here = "http://all.localhost:8390";
    const inSuite = "http://all.localhost:8350/things/1";
    const inProduction = "https://beyondles.ai/things/1";

    expect(
      addressOf(linked(inSuite, "http://all.localhost:8350"), ref, here),
    ).toBe(inSuite);
    expect(
      addressOf(linked(inProduction, "http://all.localhost:8350"), ref, here),
    ).toBeNull();
    expect(addressOf(linked(inProduction), ref, here)).toBeNull();
  });

  it("is built by no file that falls back to the production Suite", () => {
    const fallback = /DEFAULT_SUITE_URL|suiteBaseUrl|beyondles\.(ai|com)/;
    expect('suiteBaseUrl(platformUrl()) ?? "https://beyondles.ai"').toMatch(
      fallback,
    );
    for (const file of [
      "src/lib/access/registry.ts",
      "src/server/access/outbox.ts",
      "src/server/access/routes.ts",
      "src/components/access/access-server.ts",
    ]) {
      const code = readFileSync(
        path.resolve(__dirname, "..", "..", file),
        "utf8",
      )
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      expect({ file, falls: fallback.test(code) }).toEqual({
        file,
        falls: false,
      });
    }
  });
});
