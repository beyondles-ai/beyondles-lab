import { beforeEach, describe, expect, it, vi } from "vitest";

const asked = vi.hoisted(() => ({ callerOfPerson: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/platform/access", async (original) => ({
  ...(await original<typeof import("@/lib/platform/access")>()),
  callerOfPerson: asked.callerOfPerson,
}));

import { ownershipOfNew } from "@/lib/access/ownership";
import {
  AccessUnavailableError,
  servicePrincipals,
  type Caller,
} from "@/lib/platform-client/core/access-list";
import { companyKeyCaller, ownJobCaller } from "@/lib/platform/access";
import { ServiceError } from "@/lib/service-errors";

import { actorOf } from "../db/actors";

/**
 * Who a new thing belongs to when a job makes it for somebody, or when this
 * Lab's own service carries out the click of an admin. What the lists hold
 * afterwards is proven on real rows in tests/db/person-erased.db.test.ts.
 */
const ORG = "11111111-1111-4111-8111-111111111111";
const OTHER_ORG = "22222222-2222-4222-8222-222222222222";
const ANNA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PLACE = `group:product-admins:examplelab:${ORG}`;
const OWN_ENTRY = { principal: `svc:examplelab:${ORG}`, level: "change" };

const person = async (mode: "session" | "key" | "token", organisationId = ORG) =>
  (await actorOf(organisationId, { userId: ANNA, admin: true, mode })).caller;
const job = ownJobCaller(ORG);
const key = companyKeyCaller({ id: "k1", organisationId: ORG, scopes: ["write"] });
const run = { ...job, callerKind: "run", reach: "org" } as Caller;

beforeEach(() => {
  asked.callerOfPerson.mockReset();
  asked.callerOfPerson.mockResolvedValue({ personUserId: ANNA });
});

describe("a job makes something for a named person", () => {
  it("it belongs to him, the job gets its entry, and he is asked about first", async () => {
    const made = await ownershipOfNew(job, "note", {
      insideParent: false,
      companyWide: true,
      forPersonUserId: ANNA.toUpperCase(),
    });
    expect(made).toMatchObject({
      ownerUserId: ANNA,
      managedBy: null,
      createdBy: null,
      entries: [OWN_ENTRY],
    });
    expect(asked.callerOfPerson).toHaveBeenCalledWith(ORG, ANNA);
  });

  it("a job of another product may, too", async () => {
    const made = await ownershipOfNew(servicePrincipals("leadlab", ORG), "note", {
      insideParent: false,
      forPersonUserId: ANNA,
    });
    expect(made).toMatchObject({
      ownerUserId: ANNA,
      entries: [{ principal: `svc:leadlab:${ORG}`, level: "change" }],
    });
  });

  it("refuses somebody who is no member any more, and waits when nobody can tell", async () => {
    const make = () =>
      ownershipOfNew(job, "note", { insideParent: false, forPersonUserId: ANNA });
    asked.callerOfPerson.mockResolvedValue(null);
    await expect(make()).rejects.toMatchObject({ code: "forbidden" });
    await expect(make()).rejects.toBeInstanceOf(ServiceError);
    asked.callerOfPerson.mockRejectedValue(new AccessUnavailableError());
    await expect(make()).rejects.toBeInstanceOf(AccessUnavailableError);
  });

  it("attack: a person, a chat, a key and a run cannot name an owner", async () => {
    for (const caller of [await person("session"), await person("token"), await person("key"), key, run])
      await expect(
        ownershipOfNew(caller, "note", { insideParent: false, forPersonUserId: ANNA }),
      ).rejects.toThrow(/Only a job/);
    expect(asked.callerOfPerson).not.toHaveBeenCalled();
  });

  it("throws inside a container, and for what is no id, instead of forgetting the wish", async () => {
    await expect(
      ownershipOfNew(job, "note_section", { insideParent: true, forPersonUserId: ANNA }),
    ).rejects.toThrow(/container/);
    for (const forPersonUserId of ["", "anna", undefined, null as never])
      await expect(
        ownershipOfNew(job, "note", { insideParent: false, forPersonUserId }),
        String(forPersonUserId),
      ).rejects.toThrow(/id of a person/);
  });
});

describe("the own service carries out the click of a person", () => {
  it("the place holds it, nobody stands on the list, and only the basis names him", async () => {
    const made = await ownershipOfNew(job, "note", {
      insideParent: false,
      askedBy: await person("session"),
    });
    expect(made).toMatchObject({ ownerUserId: null, managedBy: PLACE, createdBy: null, entries: [] });
    expect(made.basis).toMatchObject({ askedBy: ANNA });
    // Without a person behind it the product stays on the list.
    const alone = await ownershipOfNew(job, "note", { insideParent: false });
    expect(alone).toMatchObject({ managedBy: PLACE, entries: [OWN_ENTRY] });
  });

  it("attack: a chat, a key, a run, a job or an admin of another organisation is nobody who clicked", async () => {
    for (const askedBy of [
      await person("token"),
      await person("key"),
      key,
      run,
      job,
      await person("session", OTHER_ORG),
      undefined,
      null as never,
    ])
      await expect(ownershipOfNew(job, "note", { insideParent: false, askedBy })).rejects.toThrow(
        /person who is present/,
      );
  });

  it("attack: nobody but the own service says for whom it acts", async () => {
    const askedBy = await person("session");
    for (const caller of [askedBy, key, servicePrincipals("leadlab", ORG)])
      await expect(ownershipOfNew(caller, "note", { insideParent: false, askedBy })).rejects.toMatchObject({
        code: "forbidden",
      });
    await expect(
      ownershipOfNew(job, "note_section", { insideParent: true, askedBy }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      ownershipOfNew(job, "note", { insideParent: false, askedBy, forPersonUserId: ANNA }),
    ).rejects.toThrow(/exclude/);
  });
});

it("without the new options everything is as before", async () => {
  expect(await ownershipOfNew(await person("session"), "note", { insideParent: false })).toMatchObject({
    ownerUserId: ANNA,
    createdBy: ANNA,
    entries: [],
  });
  expect(await ownershipOfNew(key, "note", { insideParent: false, companyWide: true })).toMatchObject({
    managedBy: PLACE,
    entries: [{ principal: "key:k1" }, { principal: `org:${ORG}` }],
  });
  expect(asked.callerOfPerson).not.toHaveBeenCalled();
});
