import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { customerColour, customerColourStyle, resolveCustomerColour } from "@/lib/customer-colour";

const NAMES = "src/lib/customer-colour-names.ts";

describe("legacy colour names (docs/FRAME.md 10.1, check 35s)", () => {
  it("maps a stored name of an older palette through the Lab's table only", () => {
    const table = { blue: "#DBEAFE", "bg-gray-100 text-gray-700": "#f3f4f6", broken: "url(x)" };
    expect(resolveCustomerColour("Blue", table)).toBe("#dbeafe");
    expect(resolveCustomerColour(" bg-gray-100 text-gray-700 ", table)).toBe("#f3f4f6");
    // A table value that is not hex gives no colour, the same as an unknown name.
    expect(resolveCustomerColour("broken", table)).toBeNull();
    expect(resolveCustomerColour("purple", table)).toBeNull();
    expect(resolveCustomerColour("#ABC", table)).toBe("#abc");
  });

  it("the template's table is empty, so stored hex stays the only colour", () => {
    expect(customerColour("blue")).toBeNull();
    expect(customerColourStyle("#112233", "color")).toEqual({ color: "#112233" });
  });

  it("check 35s passes literal name to hex entries and fails anything else", async () => {
    const { legacyColourNameFindings } = await import("../../scripts/support/lab-extensions.mjs");
    const of = (text: string, other: { rel: string; text: string }[] = []) =>
      legacyColourNameFindings([{ rel: NAMES, text }, ...other]);
    expect(of(readFileSync(NAMES, "utf8"))).toEqual([]);
    expect(of('export const LEGACY_COLOUR_NAMES: Readonly<Record<string, string>> = { blue: "#dbeafe", "bg-gray-100 text-gray-700": "#f3f4f6" };')).toEqual([]);
    expect(of('export const LEGACY_COLOUR_NAMES = { blue: "red" };').join()).toContain("check 35s");
    expect(of("export const LEGACY_COLOUR_NAMES = { blue: someValue };").join()).toContain("check 35s");
    expect(of('import x from "y";\nexport const LEGACY_COLOUR_NAMES = {};').join()).toContain("check 35s");
    expect(of("export const OTHER = {};").join()).toContain("LEGACY_COLOUR_NAMES");
    expect(
      of("export const LEGACY_COLOUR_NAMES = {};", [{ rel: "src/app/(app)/x/page.tsx", text: 'import { LEGACY_COLOUR_NAMES } from "@/lib/customer-colour-names";' }]).join(),
    ).toContain("check 35s");
  });
});
