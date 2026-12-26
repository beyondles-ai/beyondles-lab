import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The start-up order of src/instrumentation.ts (docs/FRAME.md 9.7): the
 * notification door refuses a Lab that is not yet a product in the platform
 * registry, so the notification types are registered only AFTER the
 * self-registration has answered. The start itself never waits for either
 * and never throws.
 */

const calls: string[] = [];
let settleRegistration: () => void = () => {};
const registerInBackground = vi.fn(
  () =>
    new Promise<void>((resolve) => {
      calls.push("registration started");
      settleRegistration = () => {
        calls.push("registration answered");
        resolve();
      };
    }),
);
const registerNotificationTypes = vi.fn(async (definition: unknown) => {
  void definition;
  calls.push("types registered");
  return { ok: true };
});
const startAccessOutbox = vi.fn(() => true);
const NOTIFICATION_TYPES = { definitionVersion: 1, groups: [], types: [] };

vi.mock("@/lib/jwt-guard", () => ({ assertProductionEnvSane: () => {} }));
vi.mock("@/lib/platform-client/core/config", () => ({
  reportDoorOnce: () => {},
}));
vi.mock("@/lib/platform/door", () => ({ door: () => null }));
vi.mock("@/lib/lab", () => ({ LAB_NAME: "A Lab" }));
vi.mock("@/lib/platform/register", () => ({ registerInBackground }));
vi.mock("@/lib/platform/function-catalogue", () => ({
  startCataloguePublisher: () => {},
}));
vi.mock("@/server/access/outbox", () => ({ startAccessOutbox }));
vi.mock("@/lib/notifications/core", () => ({ registerNotificationTypes }));
vi.mock("@/lib/notification-types", () => ({ NOTIFICATION_TYPES }));

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("src/instrumentation.ts start-up order", () => {
  const runtime = process.env.NEXT_RUNTIME;
  beforeEach(() => {
    process.env.NEXT_RUNTIME = "nodejs";
    calls.length = 0;
    registerInBackground.mockClear();
    registerNotificationTypes.mockClear();
    startAccessOutbox.mockClear();
  });
  afterEach(() => {
    if (runtime === undefined) delete process.env.NEXT_RUNTIME;
    else process.env.NEXT_RUNTIME = runtime;
    vi.restoreAllMocks();
  });

  it("registers the notification types only after the self-registration answered", async () => {
    const { register } = await import("@/instrumentation");
    await register();
    await flush();
    expect(registerInBackground).toHaveBeenCalledTimes(1);
    expect(registerNotificationTypes).not.toHaveBeenCalled();

    settleRegistration();
    await flush();
    expect(registerNotificationTypes).toHaveBeenCalledWith(NOTIFICATION_TYPES);
    expect(calls).toEqual([
      "registration started",
      "registration answered",
      "types registered",
    ]);
  });

  it("does not block the start while the self-registration is pending", async () => {
    const { register } = await import("@/instrumentation");
    const started = await Promise.race([
      register().then(() => "started"),
      new Promise((resolve) => setTimeout(() => resolve("blocked"), 50)),
    ]);
    expect(started).toBe("started");
    settleRegistration();
    await flush();
  });

  it("never throws: a failing registration of the types logs one warning line", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    registerNotificationTypes.mockImplementationOnce(() => {
      throw new Error("door down");
    });
    const { register } = await import("@/instrumentation");
    await expect(register()).resolves.toBeUndefined();
    settleRegistration();
    await flush();
    expect(registerNotificationTypes).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("starts the access outbox once, without waiting for the platform", async () => {
    const { register } = await import("@/instrumentation");
    await register();
    expect(startAccessOutbox).toHaveBeenCalledTimes(1);
    settleRegistration();
    await flush();
  });

  it("an access outbox that cannot start never stops the Lab", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    startAccessOutbox.mockImplementationOnce(() => {
      throw new TypeError("broken setting");
    });
    const { register } = await import("@/instrumentation");
    await expect(register()).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith("access_outbox=failed reason=TypeError");
    settleRegistration();
    await flush();
  });

  it("does nothing outside the Node runtime", async () => {
    process.env.NEXT_RUNTIME = "edge";
    const { register } = await import("@/instrumentation");
    await register();
    expect(registerInBackground).not.toHaveBeenCalled();
    expect(registerNotificationTypes).not.toHaveBeenCalled();
    expect(startAccessOutbox).not.toHaveBeenCalled();
  });
});
