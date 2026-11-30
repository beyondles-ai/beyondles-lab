import { describe, expect, it } from "vitest";

import {
  ALL_SCOPES,
  DEFAULT_KEY_SCOPES,
  FULL_ACCESS,
  LAB_SCOPES,
  hasScopes,
  hasScopesFor,
  missingScopes,
  missingScopesFor,
  normaliseKeyScopes,
  onBehalfScopes,
  scopesFromClaims,
} from "@/lib/scopes";
import { FUNCTIONS } from "@/server/functions.manifest";

/** Scopes on machine credentials: a small generic model, one place for each rule. */

describe("the scope vocabulary", () => {
  it("is read, write and the Lab's own extra scopes", () => {
    expect(ALL_SCOPES).toEqual(["read", "write", ...Object.keys(LAB_SCOPES)]);
    expect(Object.keys(LAB_SCOPES)).toContain("notes:delete");
  });

  it("gives a new key read only", () => {
    expect(DEFAULT_KEY_SCOPES).toEqual(["read"]);
  });

  it("labels every Lab scope in German and English", () => {
    for (const [name, label] of Object.entries(LAB_SCOPES)) {
      expect(label.de.length, name).toBeGreaterThan(0);
      expect(label.en.length, name).toBeGreaterThan(0);
    }
  });
});

describe("hasScopes / missingScopes", () => {
  it("needs every scope asked for; write does not imply read or anything else", () => {
    expect(hasScopes(["read"], ["read"])).toBe(true);
    expect(hasScopes(["write"], ["read"])).toBe(false);
    expect(hasScopes(["read", "write"], ["write", "notes:delete"])).toBe(false);
    expect(missingScopes(["read", "write"], ["write", "notes:delete"])).toEqual(
      ["notes:delete"],
    );
    expect(hasScopes(["read"], [])).toBe(true);
  });

  it("the legacy full-access marker covers every scope, also future ones", () => {
    expect(hasScopes([FULL_ACCESS], ["read", "write", "notes:delete"])).toBe(
      true,
    );
    expect(missingScopes([FULL_ACCESS], ALL_SCOPES)).toEqual([]);
  });

  it("an empty grant covers nothing", () => {
    expect(missingScopes([], ["read"])).toEqual(["read"]);
  });
});

describe("missingScopesFor / hasScopesFor (area scopes, #495)", () => {
  const list = FUNCTIONS.listNotes;
  const create = FUNCTIONS.createNote;
  const remove = FUNCTIONS.deleteNote;

  it("an area scope stands in for the base scope of its own area only", () => {
    expect(hasScopesFor(["notes:read"], list)).toBe(true);
    expect(hasScopesFor(["notes:write"], create)).toBe(true);
    expect(hasScopesFor(["keys:read"], list)).toBe(false);
    expect(missingScopesFor(["keys:read"], list)).toEqual(["read"]);
  });

  it("A:write does not satisfy read, and an extra stays required", () => {
    expect(missingScopesFor(["notes:write"], list)).toEqual(["read"]);
    expect(missingScopesFor(["notes:write"], remove)).toEqual(["notes:delete"]);
    expect(missingScopesFor(["notes:delete"], remove)).toEqual(["write"]);
    expect(hasScopesFor(["notes:write", "notes:delete"], remove)).toBe(true);
  });

  it("a token's area scopes keep their area, prefix stripped; another product's are dropped", () => {
    expect(
      scopesFromClaims({
        aud: "examplelab",
        sub: "u1",
        scp: ["examplelab:notes:read", "leadlab:notes:write"],
      }),
    ).toEqual(["notes:read"]);
  });

  it("broad scopes and the full-access marker behave exactly as before", () => {
    for (const fn of Object.values(FUNCTIONS)) {
      for (const granted of [
        ["read"],
        ["write"],
        ["read", "write"],
        ["read", "write", "notes:delete"],
        [FULL_ACCESS],
        [],
      ]) {
        expect(
          missingScopesFor(granted, fn),
          JSON.stringify([granted, fn.scopes]),
        ).toEqual(missingScopes(granted, fn.scopes));
      }
    }
  });
});

describe("normaliseKeyScopes (what the key form may store)", () => {
  it("keeps known scopes in vocabulary order, without duplicates", () => {
    expect(
      normaliseKeyScopes(["notes:delete", "read", "read", "write"]),
    ).toEqual(["read", "write", "notes:delete"]);
  });

  it("drops unknown values and never stores the legacy marker", () => {
    expect(normaliseKeyScopes(["read", "admin", FULL_ACCESS, 7])).toEqual([
      "read",
    ]);
  });

  it("falls back to read only when nothing usable was chosen", () => {
    expect(normaliseKeyScopes([])).toEqual(["read"]);
    expect(normaliseKeyScopes(["bogus"])).toEqual(["read"]);
  });
});

describe("onBehalfScopes (the fallback rule for tokens without scp)", () => {
  it("a token that names a person gets read, write and the Lab's extra scopes", () => {
    expect(onBehalfScopes({ personUserId: "u-1", scp: undefined })).toEqual(
      ALL_SCOPES,
    );
  });

  it("a token without a person (organisation or collection agent) gets read and write only", () => {
    expect(onBehalfScopes({ personUserId: null, scp: undefined })).toEqual([
      "read",
      "write",
    ]);
  });

  it("a token that carries scp gets NO fallback scopes (fail closed)", () => {
    expect(onBehalfScopes({ personUserId: "u-1", scp: [] })).toEqual([]);
    expect(
      onBehalfScopes({ personUserId: "u-1", scp: ["examplelab:write"] }),
    ).toEqual([]);
  });
});

describe("scopesFromClaims (the one mapping from a token to scopes)", () => {
  it("a key token gets exactly its scp for this Lab, prefix stripped", () => {
    expect(
      scopesFromClaims({
        aud: "examplelab",
        sub: "u-1",
        scp: ["examplelab:read", "examplelab:notes:delete"],
      }),
    ).toEqual(["read", "notes:delete"]);
  });

  it("drops another product's scopes and never adds the fallback", () => {
    expect(
      scopesFromClaims({
        aud: "examplelab",
        sub: "u-1",
        scp: ["brain:read", "leadlab:write", "examplelab"],
      }),
    ).toEqual([]);
    expect(
      scopesFromClaims({
        aud: "examplelab",
        sub: "u-1",
        scp: ["examplelab:write", "brain:write"],
      }),
    ).toEqual(["write"]);
  });

  it("a classic token without scp gets the fallback rule, by the person the Lab found", () => {
    expect(scopesFromClaims({ aud: "examplelab", sub: "u-1" })).toEqual(
      ALL_SCOPES,
    );
    expect(
      scopesFromClaims(
        { aud: "examplelab", sub: "u-1" },
        { personUserId: null },
      ),
    ).toEqual(["read", "write"]);
    expect(
      scopesFromClaims({ aud: "examplelab" }, { personUserId: "u-2" }),
    ).toEqual(ALL_SCOPES);
  });
});
