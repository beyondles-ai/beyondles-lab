import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { complete } from "@/lib/platform/llm";
import { sendMail } from "@/lib/platform/mail";
import {
  brain,
  forgetMemory,
  resetBrainClientForTests,
} from "@/lib/platform/memory";

import { expectDueButSilent, playOutside } from "../support/outside";

/**
 * The doors to the outside, played and counted (need N21). A test that says
 * "nothing was sent" is worth something only if something was due and if no
 * call slipped past the counter.
 */
const PLATFORM = "https://platform.test";
const BRAIN = "https://brain.test";
const ORG = "11111111-1111-4111-8111-111111111111";

const mail = (over: Partial<Parameters<typeof sendMail>[0]> = {}) => ({
  organisationId: ORG,
  action: "reminder",
  to: [{ email: "anna@example.com" }],
  subject: "Tomorrow",
  text: "the body of the mail",
  idempotencyKey: "r1:reminder",
  ...over,
});
const question = {
  organisationId: ORG,
  action: "summarise",
  messages: [{ role: "user" as const, content: "the words of a note" }],
};

let network: ReturnType<typeof vi.fn>;
beforeEach(() => {
  resetBrainClientForTests();
  vi.stubEnv("PLATFORM_API_URL", PLATFORM);
  vi.stubEnv("PLATFORM_API_KEY", "service-key");
  vi.stubEnv("PLATFORM_MAIL_ENABLED", "true");
  vi.stubEnv("BRAIN_API_URL", BRAIN);
  vi.stubEnv("ON_BEHALF_ISSUER", "beyondles-platform:staging");
  network = vi.fn(async () => Response.json({}));
  vi.stubGlobal("fetch", network);
});
afterEach(() => {
  // Whatever a case did, the real way out was never taken.
  expect(network).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** The Lab uses the global; the spy above stays untouched as the proof. */
const play = (...args: Parameters<typeof playOutside>) => {
  const outside = playOutside(...args);
  vi.stubGlobal("fetch", outside.fetch);
  return outside;
};

describe("mails", () => {
  it("a mail through the Lab's own mail door is counted once", async () => {
    const outside = play();
    expect(await sendMail(mail())).toMatchObject({ ok: true });
    expect(outside.mails).toEqual([
      {
        to: "anna@example.com",
        subject: "Tomorrow",
        idempotencyKey: "r1:reminder",
      },
    ]);
    expect(outside.calls).toEqual([]);
  });

  it("the same key twice is two calls: the platform folds them, this counts them", async () => {
    const outside = play();
    await sendMail(mail());
    await sendMail(mail());
    expect(outside.mails.map((one) => one.idempotencyKey)).toEqual([
      "r1:reminder",
      "r1:reminder",
    ]);
  });

  it("names everybody who gets it, copies too", async () => {
    const outside = play();
    await sendMail(
      mail({
        to: [{ email: "anna@example.com" }, { email: "ben@example.com" }],
        cc: [{ email: "cleo@example.com" }],
        bcc: [{ email: "dora@example.com" }],
      }),
    );
    expect(outside.mails[0]).toMatchObject({
      to: "anna@example.com, ben@example.com",
      copies: ["cleo@example.com", "dora@example.com"],
    });
  });

  it("fails as often as it was told to, and the repeat is counted", async () => {
    const outside = play();
    outside.failNext("mail", 503);
    expect(await sendMail(mail())).toMatchObject({ ok: true });
    expect(outside.mails).toHaveLength(2);

    outside.failNext("mail", 422);
    expect(await sendMail(mail())).toMatchObject({ ok: false, status: 422 });
    expect(await sendMail(mail())).toMatchObject({ ok: true });
    expect(() => outside.failNext("mail", 200)).toThrow(/400 to 599/);
  });

  it("answers what the test hands in", async () => {
    const outside = play({
      mail: async (request) => {
        const body = (await request.json()) as { subject: string };
        return Response.json({
          success: true,
          data: { messageId: body.subject, mode: "played" },
        });
      },
    });
    expect(await sendMail(mail())).toEqual({
      ok: true,
      messageId: "Tomorrow",
      mode: "played",
    });
    expect(outside.mails).toHaveLength(1);
  });
});

describe("the AI door and The Brain", () => {
  it("counts a paid call with its address and never keeps what was said", async () => {
    const outside = play();
    expect(await complete(question)).toMatchObject({ ok: true });
    expect(outside.calls).toEqual([
      { host: "platform.test", path: "/api/llm/complete", method: "POST" },
    ]);
    expect(JSON.stringify(outside)).not.toContain("the words of a note");
  });

  it("lets The Brain forget, with the token the platform gives for it", async () => {
    const outside = play();
    const forget = () => forgetMemory(ORG, { sourceRef: "note:1" }, { reason: "source_forbids" });
    expect(await forget()).toEqual({ status: "forgotten", deleted: 0 });
    expect(outside.calls).toEqual([
      { host: "platform.test", path: "/api/on-behalf/token", method: "POST" },
      { host: "brain.test", path: "/api/memory/forget", method: "POST" },
    ]);
    outside.failNext("brain", 500);
    expect(await forget()).toMatchObject({ status: "failed" });
    // One door's failure is not another's.
    outside.failNext("ai", 500);
    expect(await forget()).toMatchObject({ status: "forgotten" });
  });

  it("takes what the Lab writes there", async () => {
    const outside = play();
    const written = await brain()!.remember(
      { organisationId: ORG },
      { kind: "fact", title: "T", content: "C", sourceRef: "note:1" },
    );
    expect(written.status).toBe("created");
    expect(outside.calls.at(-1)?.path).toBe("/api/memory/remember");
  });

  it("a kind of answer nobody handed in is an error, not a guess", async () => {
    const outside = play();
    await expect(
      outside.fetch(`${PLATFORM}/api/media/image`, { method: "POST" }),
    ).rejects.toThrow(/answers\.ai/);
    expect(outside.calls).toHaveLength(1);
  });
});

describe("everything else", () => {
  it.each([
    ["an unknown host", "https://example.com/hook"],
    ["the mail door of another host", "https://other.test/api/mail/send"],
    ["a host that only begins alike", `${PLATFORM}.example.com/api/mail/send`],
    [
      "a host behind a user name",
      "https://platform.test@example.com/api/mail/send",
    ],
    ["another port", `${PLATFORM}:8443/api/mail/send`],
    ["plain http", "http://platform.test/api/mail/send"],
    ["an unknown path of the platform", `${PLATFORM}/api/other`],
  ])("%s is refused and still counted", async (_, address) => {
    const outside = play();
    await expect(
      outside.fetch(address, { method: "POST", body: "{}" }),
    ).rejects.toThrow(/nobody plays/);
    expect(outside.mails).toEqual([]);
    expect(outside.calls).toHaveLength(1);
    expect(outside.refused).toEqual(outside.calls);
  });

  it("without the addresses in the settings there is no door at all", async () => {
    vi.stubEnv("PLATFORM_API_URL", "");
    vi.stubEnv("BRAIN_API_URL", "");
    const outside = play();
    for (const address of [
      `${PLATFORM}/api/mail/send`,
      `${BRAIN}/api/memory/forget`,
    ])
      await expect(outside.fetch(address, { method: "POST" })).rejects.toThrow(
        /nobody plays/,
      );
  });

  it("goes to another player, exactly as it came, when the test hands one in", async () => {
    const rest = vi.fn(async () => Response.json({ rest: true }));
    const outside = play({}, rest as unknown as typeof fetch);
    const init = { method: "GET", headers: { a: "b" } };
    const address = `${PLATFORM}/api/access/me?product=x`;
    expect(await (await outside.fetch(address, init)).json()).toEqual({
      rest: true,
    });
    expect(rest).toHaveBeenCalledWith(address, init);
    expect(outside.calls).toEqual([
      { host: "platform.test", path: "/api/access/me", method: "GET" },
    ]);
    expect(outside.refused).toEqual([]);
    // The three doors stay here.
    await sendMail(mail());
    expect(rest).toHaveBeenCalledTimes(1);
  });
});

describe("due, but silent", () => {
  it("is red when nothing was due: such a test proves nothing", () => {
    for (const due of [0, -1, Number.NaN, 0.5])
      expect(() => expectDueButSilent(playOutside(), due)).toThrow(
        /nothing was due/,
      );
    expect(() => expectDueButSilent(playOutside(), 1)).not.toThrow();
  });

  it("is red for a mail, a paid call and a call to The Brain", async () => {
    const acts: [RegExp, () => Promise<unknown>][] = [
      [/mail to anna@example\.com/, () => sendMail(mail())],
      [/api\/llm\/complete/, () => complete(question)],
      [/api\/memory\/forget/, () => forgetMemory(ORG, { sourceRef: "note:1" }, { reason: "source_forbids" })],
    ];
    for (const [what, act] of acts) {
      resetBrainClientForTests();
      const outside = play();
      await act();
      expect(() => expectDueButSilent(outside, 1)).toThrow(what);
    }
  });

  it("is red for a mail that failed: it was sent all the same", async () => {
    const outside = play();
    outside.failNext("mail", 422);
    await sendMail(mail());
    expect(() => expectDueButSilent(outside, 1)).toThrow(/mail to/);
  });

  it("is red for a call that was refused and swallowed on the way", async () => {
    const outside = play();
    // `sendMail` never throws, so the test alone would not notice.
    const elsewhere = {
      PLATFORM_API_URL: "https://elsewhere.test",
      PLATFORM_API_KEY: "k",
      PLATFORM_MAIL_ENABLED: "true",
    };
    expect(await sendMail(mail(), outside.fetch, elsewhere)).toMatchObject({
      ok: false,
    });
    expect(outside.mails).toEqual([]);
    expect(() => expectDueButSilent(outside, 1)).toThrow(/elsewhere\.test/);
  });

  it("is green for questions and the report of the job, red for a message through the platform", async () => {
    const outside = play({}, (async () =>
      Response.json({ success: true })) as typeof fetch);
    await outside.fetch(`${PLATFORM}/api/access/me`);
    await outside.fetch(`${PLATFORM}/api/v1/ops/report`, { method: "POST" });
    expect(() => expectDueButSilent(outside, 2)).not.toThrow();

    await outside.fetch(`${PLATFORM}/api/v1/notify`, { method: "POST" });
    expect(() => expectDueButSilent(outside, 2)).toThrow(/api\/v1\/notify/);
    // A test may name a call it expects, and only that one.
    expect(() =>
      expectDueButSilent(outside, 2, (call) => call.path === "/api/v1/notify"),
    ).not.toThrow();
    await sendMail(mail());
    expect(() => expectDueButSilent(outside, 2, () => true)).toThrow(/mail to/);
  });
});
