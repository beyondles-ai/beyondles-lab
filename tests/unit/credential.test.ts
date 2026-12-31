import { describe, expect, it } from "vitest";
import { carriesOtherProof, readCredential } from "@/lib/credential";
import { ApiError } from "@/lib/api-errors";
import { API_KEY_PREFIX } from "@/lib/lab";

const labKey = `${API_KEY_PREFIX}abcdefghijklmnopqrstuvwxyz012345`;
const oboToken = "eyJhbGciOiJFZERTQSIsInR5cCI6ImJleW9uZGxlcy1vYm8rand0In0.eyJzdWIiOiJ4In0.c2ln";

function req(headers: Record<string, string>): Request {
  return new Request("http://lab.test/api/v1/x", { headers });
}

function code(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    if (error instanceof ApiError) return `${error.status}:${error.code}`;
    throw error;
  }
  return undefined;
}

describe("readCredential", () => {
  it("reads x-api-key as a key", () => {
    expect(readCredential(req({ "x-api-key": ` ${labKey} ` }))).toEqual({ kind: "key", value: labKey, via: "x-api-key" });
  });

  it("reads a Bearer value with the Lab key prefix as a Lab key", () => {
    expect(readCredential(req({ authorization: `Bearer ${labKey}` }))).toEqual({
      kind: "key",
      value: labKey,
      via: "bearer",
    });
  });

  it("accepts the same Lab key in both headers", () => {
    expect(readCredential(req({ authorization: `Bearer ${labKey}`, "x-api-key": labKey })).kind).toBe("key");
  });

  it("answers 400 ambiguous when the two headers differ", () => {
    expect(code(() => readCredential(req({ authorization: `Bearer ${labKey}`, "x-api-key": `${labKey}x` })))).toBe(
      "400:ambiguous_credential",
    );
  });

  it("keeps any other Bearer on the on-behalf path", () => {
    expect(readCredential(req({ authorization: `Bearer ${oboToken}` }))).toEqual({ kind: "on-behalf", token: oboToken });
  });

  it("answers 400 ambiguous for an on-behalf token plus x-api-key", () => {
    expect(code(() => readCredential(req({ authorization: `Bearer ${oboToken}`, "x-api-key": labKey })))).toBe(
      "400:ambiguous_credential",
    );
  });

  it("never treats a foreign Bearer value as a key", () => {
    expect(readCredential(req({ authorization: "Bearer bk_something" }))).toEqual({ kind: "none" });
    expect(readCredential(req({}))).toEqual({ kind: "none" });
  });
});

describe("carriesOtherProof", () => {
  it("sees every proof besides the cookie, also an empty or broken one", () => {
    for (const [name, value] of [["authorization", "Basic x"], ["authorization", ""], ["x-user-token", "t"], ["X-Api-Key", "k"]] as const) {
      expect(carriesOtherProof(new Headers([[name, value]])), `${name}: "${value}"`).toBe(true);
    }
  });

  it("does not take the cookie for one", () => {
    expect(carriesOtherProof(new Headers({ cookie: "platform-auth-token=t", "user-agent": "x" }))).toBe(false);
  });
});
