import { describe, expect, it } from "vitest";

import { isConfirmed } from "@/lib/confirm";
import { customerColour, customerColourStyle } from "@/lib/customer-colour";
import { inlineStyleColourHits, nativeDialogHits } from "../../scripts/support/design-rules.mjs";

/**
 * Customer colours from data and the frame's confirm step (docs/FRAME.md
 * 10.1, block 13).
 */

describe("customerColourStyle", () => {
  it("renders a stored hex colour", () => {
    expect(customerColour(" #A1B2C3 ")).toBe("#a1b2c3");
    expect(customerColourStyle("#abc")).toEqual({ backgroundColor: "#abc" });
    expect(customerColourStyle("#112233", "borderColor")).toEqual({ borderColor: "#112233" });
  });
  it("gives no style for anything that is not a hex colour", () => {
    for (const bad of ["red", "bg-blue-500", "#12345", "url(x)", "#fff;background:url(x)", "var(--x)", null, 12]) {
      expect(customerColourStyle(bad)).toBeUndefined();
    }
    expect(customerColourStyle("#fff", "backgroundImage" as never)).toBeUndefined();
  });
});

describe("block 13: a colour in an inline style object", () => {
  it("passes the helper, a spread of it, a theme variable and non-colour styles", () => {
    const code = [
      "<span style={customerColourStyle(stage.colour)} />",
      "<i style={{ ...customerColourStyle(label.colour, \"borderColor\"), width: 8 }} />",
      "<p style={{ color: \"var(--bad)\" }} />",
      "<div style={{ width: `${pct}%`, background: \"transparent\" }} />",
      "<CustomerColour colour={stage.colour}>{stage.name}</CustomerColour>",
    ].join("\n");
    expect(inlineStyleColourHits(code)).toEqual([]);
  });
  it("still fails a stored value set directly, a literal and a constant", () => {
    const code = [
      "<span style={{ background: advisor.color }} />",
      "<span style={{ borderColor: \"#ff0000\" }} />",
      "<span style={{",
      "  width: 4,",
      "  color: COLOURS.red,",
      "}} />",
      "<span style={{ fill: \"red\" }} />",
    ].join("\n");
    // Line 2, a quoted hex, is the raw hex rule's finding (block 13), not a second one here.
    expect(inlineStyleColourHits(code).map((h: { n: number }) => h.n)).toEqual([1, 5, 7]);
  });
  it("does not mistake a nested object or a non-style prop", () => {
    expect(inlineStyleColourHits("<Chart options={{ color: x }} />\n<span style={{ width: f({ color: x }) }} />")).toEqual([]);
  });
  it("still fails a colour brought in by a spread that is not the helper", () => {
    const code = [
      "<span style={{ ...{ color: stage.color } }} />",
      "<span style={{ width: 2, ...(on ? { background: x } : {}) }} />",
      "<span style={{ ...f({ color: x }) }} />",
    ].join("\n");
    expect(inlineStyleColourHits(code).map((h: { n: number }) => h.n)).toEqual([1, 2, 3]);
  });
});

describe("the frame's confirm step", () => {
  it("only an explicit yes confirms", () => {
    const yes = new FormData();
    yes.set("confirmed", "yes");
    expect(isConfirmed(yes)).toBe(true);
    const no = new FormData();
    expect(isConfirmed(no)).toBe(false);
    no.set("confirmed", "on");
    expect(isConfirmed(no)).toBe(false);
  });
  it("the native dialog stays forbidden", () => {
    expect(nativeDialogHits("if (window.confirm(t(\"sure\"))) remove();")).toHaveLength(1);
    expect(nativeDialogHits("<ConfirmForm action={remove} title={t(\"t\")} body={t(\"b\")} />")).toEqual([]);
  });
});
