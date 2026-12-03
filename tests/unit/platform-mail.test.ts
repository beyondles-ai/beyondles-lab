import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { getMailStatus, sendMail } from "@/lib/platform/mail";
import { mailDoorFindings } from "../../scripts/support/lab-extensions.mjs";

/**
 * The one mail extension point (docs/FRAME.md 7c, check 35m). The platform
 * door offers attachments, the acting person's userId and a status lookup
 * (platform-api POST /api/mail/send, GET /api/mail/status/:messageId). Labs
 * had wrapped those themselves; the template now forwards them, and only
 * src/lib/platform/mail.ts may call the mail door.
 */

const ORG = "11111111-1111-4111-8111-111111111111";
const MSG = "22222222-2222-4222-8222-222222222222";

beforeEach(() => {
  vi.stubEnv("PLATFORM_API_URL", "https://platform.test");
  vi.stubEnv("PLATFORM_API_KEY", "lab-service-key");
});
afterEach(() => vi.unstubAllEnvs());

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("sendMail", () => {
  it("forwards attachments and userId to the door", async () => {
    const fetchImpl = vi.fn(async () => json(202, { success: true, data: { messageId: MSG, mode: "platform" } }));
    const result = await sendMail(
      {
        organisationId: ORG,
        action: "invite",
        to: [{ email: "a@example.com" }],
        subject: "Hi",
        text: "x",
        idempotencyKey: "r1:invite",
        userId: "u1",
        attachments: [{ filename: "invite.ics", contentBase64: "QkVHSU4=", contentType: "text/calendar" }],
      },
      fetchImpl as unknown as typeof fetch,
    );
    expect(result).toEqual({ ok: true, messageId: MSG, mode: "platform" });
    const body = JSON.parse((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body.userId).toBe("u1");
    expect(body.attachments).toEqual([{ filename: "invite.ics", contentBase64: "QkVHSU4=", contentType: "text/calendar" }]);
  });

  it("forwards cc and bcc to the door, also from sendCustomerMail (round 6, item g)", async () => {
    const { sendCustomerMail } = await import("@/lib/platform/customer-mail");
    const fetchImpl = vi.fn(async () => json(202, { success: true, data: { messageId: MSG, mode: "platform" } }));
    const mail = {
      organisationId: ORG,
      action: "handover",
      to: [{ email: "a@example.com" }],
      cc: [{ email: "copy@example.com", name: "Copy" }],
      bcc: [{ email: "hidden@example.com" }],
      subject: "s",
      text: "t",
      idempotencyKey: "h1:handover",
    };
    await sendMail(mail, fetchImpl as unknown as typeof fetch);
    await sendCustomerMail({ ...mail, sender: { name: "Shop" } }, fetchImpl as unknown as typeof fetch);
    for (const call of fetchImpl.mock.calls as unknown as [string, RequestInit][]) {
      const body = JSON.parse(call[1].body as string);
      expect(body.cc).toEqual([{ email: "copy@example.com", name: "Copy" }]);
      expect(body.bcc).toEqual([{ email: "hidden@example.com" }]);
    }
  });

  it("sends no cc or bcc field when none is given", async () => {
    const fetchImpl = vi.fn(async () => json(202, { success: true, data: { messageId: MSG, mode: "platform" } }));
    await sendMail(
      { organisationId: ORG, action: "x", to: [{ email: "a@example.com" }], subject: "s", text: "t", idempotencyKey: "k" },
      fetchImpl as unknown as typeof fetch,
    );
    const body = JSON.parse((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect("cc" in body || "bcc" in body).toBe(false);
  });

  it("refuses an attachment with a path in its name before calling the door", async () => {
    const fetchImpl = vi.fn();
    const result = await sendMail(
      {
        organisationId: ORG,
        action: "x",
        to: [{ email: "a@example.com" }],
        subject: "s",
        text: "t",
        idempotencyKey: "k",
        attachments: [{ filename: "../a.pdf", contentBase64: "QQ==", contentType: "application/pdf" }],
      },
      fetchImpl as unknown as typeof fetch,
    );
    expect(result).toMatchObject({ ok: false, status: 400, code: "VALIDATION" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("getMailStatus", () => {
  it("returns the status of a message", async () => {
    const fetchImpl = vi.fn(async () =>
      json(200, { success: true, data: { messageId: MSG, status: "delivered", events: [] } }),
    );
    const result = await getMailStatus(MSG, fetchImpl as unknown as typeof fetch);
    expect(result).toEqual({ ok: true, messageId: MSG, status: "delivered" });
    expect((fetchImpl.mock.calls[0] as unknown as [string])[0]).toBe(`https://platform.test/api/mail/status/${MSG}`);
  });

  it("refuses a non-uuid id and passes the door's refusal through", async () => {
    const fetchImpl = vi.fn(async () => json(404, { success: false, error: { code: "MAIL_MESSAGE_NOT_FOUND", message: "no" } }));
    expect(await getMailStatus("../x", fetchImpl as unknown as typeof fetch)).toMatchObject({ ok: false, code: "VALIDATION" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await getMailStatus(MSG, fetchImpl as unknown as typeof fetch)).toMatchObject({
      ok: false,
      status: 404,
      code: "MAIL_MESSAGE_NOT_FOUND",
    });
  });
});

describe("check 35m: one mail door", () => {
  it("passes the template's mail module and comments elsewhere", () => {
    expect(
      mailDoorFindings([
        { rel: "src/lib/platform/mail.ts", text: 'fetch(`${u}/api/mail/send`);\n' },
        { rel: "src/lib/platform/ops.ts", text: "// the old way: POST /api/mail/send\n" },
      ]),
    ).toEqual([]);
  });

  it("fails an own wrapper of the mail door", () => {
    const findings = mailDoorFindings([
      { rel: "src/lib/email/mail-door.ts", text: 'await fetch(base + "/api/mail/status/" + id);\n' },
    ]).join("\n");
    expect(findings).toMatch(/src\/lib\/email\/mail-door\.ts/);
    expect(findings).toMatch(/35m/);
  });

  it("fails a door path split into string pieces", () => {
    const findings = mailDoorFindings([{ rel: "src/x.ts", text: 'fetch(base + "/api/" + "mail/status/" + id);\n' }]).join("\n");
    expect(findings).toMatch(/src\/x\.ts/);
    expect(mailDoorFindings([{ rel: "src/y.ts", text: 'const p = "/api/" + "notes";\n' }])).toEqual([]);
  });
});
