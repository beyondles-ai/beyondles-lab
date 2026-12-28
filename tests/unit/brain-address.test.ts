import { describe, expect, it } from "vitest";

import { brainAddressProblem, type LabEnvironment } from "@/lib/platform/memory";

/**
 * The address of The Brain against the address of the platform: the Lab's own
 * `brainAddressProblem` is asked, so the comparison may be written in any way
 * that answers rightly. A wrong comparison can send a customer's text to the
 * wrong service, or close the Lab's way to The Brain.
 */

type Problem = (url: string, environment: LabEnvironment, platformApiUrl?: string) => string | null;

/** `same`: both addresses name one service, so the Brain address must be refused. */
const CASES: readonly { name: string; brain: string; platform: string; same: boolean }[] = [
  {
    name: "two ports that differ only in the last digit",
    brain: "http://localhost:3336",
    platform: "http://localhost:3335",
    same: false,
  },
  {
    name: "the same host with another port",
    brain: "http://localhost:4001",
    platform: "http://localhost:3345",
    same: false,
  },
  {
    name: "the same address, with a final slash on one side",
    brain: "https://brain.lab.example.com/",
    platform: "https://brain.lab.example.com",
    same: true,
  },
  {
    name: "the same address without a final slash",
    brain: "https://brain.lab.example.com",
    platform: "https://brain.lab.example.com",
    same: true,
  },
  {
    name: "the same host in capital letters",
    brain: "https://BRAIN.Lab.Example.com",
    platform: "https://brain.lab.example.com",
    same: true,
  },
  {
    name: "the same host with a final dot",
    brain: "https://brain.lab.example.com.",
    platform: "https://brain.lab.example.com",
    same: true,
  },
];

/** The names of the cases a comparison gets wrong. */
function wronglyAnswered(problem: Problem): string[] {
  return CASES.filter(({ brain, platform, same }) => (problem(brain, "unknown", platform) !== null) !== same).map(
    ({ name }) => name,
  );
}

describe("the address of The Brain is told apart from the platform by host and port", () => {
  it("answers every case rightly", () => {
    expect(wronglyAnswered(brainAddressProblem)).toEqual([]);
  });

  /** Two comparisons that stood in Labs, to show that the cases above find them. */
  const comparing =
    (authority: (url: URL) => string): Problem =>
    (url, _environment, platformApiUrl = "") =>
      authority(new URL(url)) === authority(new URL(platformApiUrl)) ? "the platform API" : null;

  it("finds a comparison that cuts the last sign of the host and port", () => {
    const cut = comparing((url) => url.host.toLowerCase().replace(/.$/, ""));
    expect(wronglyAnswered(cut)).toContain("two ports that differ only in the last digit");
  });

  it("finds a comparison that leaves the port out", () => {
    const portless = comparing((url) => url.hostname.toLowerCase().replace(/\.$/, ""));
    expect(wronglyAnswered(portless)).toContain("the same host with another port");
  });
});
