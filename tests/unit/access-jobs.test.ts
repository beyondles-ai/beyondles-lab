import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const upsert = vi.hoisted(() =>
  vi.fn<(args: unknown) => Promise<unknown>>(async () => ({})),
);
vi.mock("@/lib/db", () => ({ db: { jobRun: { upsert } } }));
const purge = vi.hoisted(() => vi.fn());
vi.mock("@/server/jobs/access-purge", () => ({ accessPurgeJob: purge }));
const reported = vi.hoisted(() =>
  vi.fn<(result: unknown) => Promise<void>>(async () => undefined),
);
vi.mock("@/server/jobs/alert", async (original) => ({
  ...(await original<typeof import("@/server/jobs/alert")>()),
  reportJobRun: reported,
}));

import {
  ACCESS_JOBS,
  dueAccessJobs,
  registerAccessJobs,
  type QueueLike,
} from "@/server/jobs/access-jobs";
import { SCHEDULED_JOBS } from "@/server/jobs/heartbeat";
import { JOBS } from "@/server/jobs/jobs";

/** The nightly jobs of the access lists where a worker or a loop starts them, not the cron of the host. */
const root = path.resolve(__dirname, "..", "..");
const names = ACCESS_JOBS.map((plan) => plan.name);

function fakeQueue(fail: { once?: keyof QueueLike } = {}) {
  const queues = new Set<string>();
  const schedules = new Map<string, { cron: string; options: object }>();
  const workers: { name: string; handler: () => Promise<unknown> }[] = [];
  const breaks = (step: keyof QueueLike) => {
    if (fail.once !== step) return;
    fail.once = undefined;
    throw new Error(`${step} is down`);
  };
  const queue: QueueLike = {
    async createQueue(name) {
      breaks("createQueue");
      queues.add(name);
    },
    async schedule(name, cron, _data, options) {
      breaks("schedule");
      if (!queues.has(name)) throw new Error(`no queue ${name}`);
      const { key } = options as { key: string };
      schedules.set(`${name}/${key}`, { cron, options: options as object });
    },
    async work(name, handler) {
      breaks("work");
      if (!queues.has(name)) throw new Error(`no queue ${name}`);
      workers.push({ name, handler });
    },
  };
  return { queue, schedules, workers };
}

beforeEach(() => {
  upsert.mockClear();
  reported.mockClear();
  purge.mockReset().mockResolvedValue({ counts: { purged: 0 } });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

describe("the list", () => {
  it("has the nightly jobs with the times and keys BookingLab runs them at", () => {
    expect(ACCESS_JOBS.map(({ name, cron, key }) => [name, cron, key])).toEqual(
      expect.arrayContaining([
        ["access-reconcile", "41 1 * * *", "access-reconcile-cron"],
        ["access-purge", "11 2 * * *", "access-purge-cron"],
      ]),
    );
    // First the keys are right, then things go for good.
    expect(names.indexOf("access-reconcile")).toBeLessThan(
      names.indexOf("access-purge"),
    );
    expect(new Set(ACCESS_JOBS.map(({ key }) => key)).size).toBe(names.length);
  });

  it("every job on it is runnable by hand and watched by the heartbeat as a nightly one", () => {
    for (const { name, run } of ACCESS_JOBS) {
      expect(JOBS[name], name).toBe(run);
      expect(
        SCHEDULED_JOBS.find((job) => job.name === name),
        name,
      ).toMatchObject({ intervalMinutes: 1440, protectsData: true });
    }
  });
});

describe("under a queue", () => {
  it("every plan gets its queue, its time and its key, in UTC and without a second try", async () => {
    const { queue, schedules, workers } = fakeQueue();
    await registerAccessJobs(queue);
    expect([...schedules]).toEqual(
      ACCESS_JOBS.map(({ name, cron, key }) => [
        `${name}/${key}`,
        {
          cron,
          options: { key, tz: "UTC", retryLimit: 0, expireInSeconds: 7200 },
        },
      ]),
    );
    expect(workers.map(({ name }) => name)).toEqual(names);
  });

  it("registering twice changes nothing, one after the other or at once", async () => {
    const { queue, schedules, workers } = fakeQueue();
    await registerAccessJobs(queue);
    await registerAccessJobs(queue);
    await Promise.all([registerAccessJobs(queue), registerAccessJobs(queue)]);
    expect(schedules.size).toBe(names.length);
    expect(workers).toHaveLength(names.length);
    const another = fakeQueue();
    await registerAccessJobs(another.queue);
    expect(another.workers).toHaveLength(names.length);
  });

  it.each(["createQueue", "schedule", "work"] as const)(
    "%s fails: the start hears it, and the next try completes without a second worker",
    async (step) => {
      const { queue, schedules, workers } = fakeQueue({ once: step });
      await expect(registerAccessJobs(queue)).rejects.toThrow("is down");
      await registerAccessJobs(queue);
      expect(schedules.size).toBe(names.length);
      expect(workers.map(({ name }) => name).sort()).toEqual([...names].sort());
    },
  );

  it("a run that throws is reported once, written as failed, and the queue hears nothing", async () => {
    const { queue, workers } = fakeQueue();
    await registerAccessJobs(queue);
    const handler = workers.find(
      ({ name }) => name === "access-purge",
    )!.handler;
    purge.mockRejectedValue(new TypeError("a title nobody may read"));
    await expect(handler()).resolves.toBeUndefined();
    expect(reported).toHaveBeenCalledTimes(1);
    expect(reported).toHaveBeenCalledWith({
      name: "access-purge",
      status: "incomplete",
      counts: {},
      reason: "TypeError",
    });
    expect(upsert).toHaveBeenCalledTimes(1);
    const { update } = upsert.mock.calls[0]![0] as { update: object };
    expect(update).toMatchObject({ lastStatus: "incomplete" });
    expect(update).not.toHaveProperty("lastSuccessAt");
    expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toContain(
      "title",
    );
  });

  it("a good run is told its moment and feeds the heartbeat", async () => {
    const { queue, workers } = fakeQueue();
    const at = new Date("2026-12-25T02:11:00Z");
    const record = vi.fn(async () => undefined);
    const report = vi.fn(async () => undefined);
    await registerAccessJobs(queue, {
      log: () => undefined,
      record,
      report,
      now: () => at,
    });
    await workers.find(({ name }) => name === "access-purge")!.handler();
    expect(purge).toHaveBeenCalledWith(at);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ name: "access-purge", status: "complete" }),
      at,
    );
    expect(report).toHaveBeenCalledTimes(1);
  });
});

describe("in a process of its own", () => {
  const due = (since: string, now: string) =>
    dueAccessJobs(new Date(since), new Date(now)).map(({ name }) => name);
  const nightly = (name: string) => name !== "brain-follow";

  it("names what fell due after the last look, up to and with this moment", () => {
    expect(due("2026-12-25T01:40:00Z", "2026-12-25T01:40:59Z")).toEqual([]);
    expect(due("2026-12-25T01:40:00Z", "2026-12-25T01:41:00Z")).toEqual([
      "access-reconcile",
    ]);
    expect(due("2026-12-25T01:41:00Z", "2026-12-25T01:42:00Z")).toEqual([]);
    expect(due("2026-12-25T01:41:00Z", "2026-12-25T02:11:00Z")).toEqual([
      "access-purge",
    ]);
  });

  it("over midnight, and after a long sleep each job once and in order", () => {
    expect(due("2026-12-25T23:59:00Z", "2026-12-26T00:01:00Z")).toEqual([]);
    expect(
      due("2026-12-25T23:59:00Z", "2026-12-26T02:12:00Z").filter(nightly),
    ).toEqual(["access-reconcile", "access-purge"]);
    // Asleep from between the two until after the first one of the next night.
    expect(
      due("2026-12-25T02:00:00Z", "2026-12-26T01:50:00Z").filter(nightly),
    ).toEqual(["access-reconcile", "access-purge"]);
    expect(due("2026-12-20T00:00:00Z", "2026-12-26T00:00:00Z")).toEqual(names);
  });

  it("nothing is due backwards or in no time", () => {
    expect(due("2026-12-26T03:00:00Z", "2026-12-25T03:00:00Z")).toEqual([]);
    expect(due("2026-12-26T01:41:00Z", "2026-12-26T01:41:00Z")).toEqual([]);
  });

  it.each([
    ["to summer time", "2027-03-27T12:00:00Z"],
    ["to winter time", "2026-10-24T12:00:00Z"],
  ])("runs once a night over the change %s", (_name, start) => {
    const zone = process.env.TZ;
    process.env.TZ = "Europe/Berlin";
    try {
      const ran: string[] = [];
      let since = new Date(start);
      for (let minute = 1; minute <= 2 * 1440; minute += 1) {
        const now = new Date(new Date(start).getTime() + minute * 60_000);
        for (const { name } of dueAccessJobs(since, now))
          ran.push(`${name} ${now.toISOString().slice(11, 16)}`);
        since = now;
      }
      for (const { name, cron } of ACCESS_JOBS) {
        const [minute, hour] = cron.split(" ").map((n) => n.padStart(2, "0"));
        expect(ran.filter((one) => one.startsWith(`${name} `))).toEqual(
          Array(2).fill(`${name} ${hour}:${minute}`),
        );
      }
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });
});

/** Who starts a nightly job: a cron script of the host, or code that registers the list. */
function startersOf(
  name: string,
  scripts: Record<string, string>,
  sources: Record<string, string>,
): string[] {
  const code = (text: string, comment: RegExp) => text.replace(comment, "");
  const word = new RegExp(`(?<![\\w-])${name}(?![\\w-])`);
  return [
    ...Object.entries(scripts)
      .filter(([, text]) => word.test(code(text, /^\s*#.*$/gm)))
      .map(([file]) => file),
    ...Object.entries(sources)
      .filter(([, text]) =>
        /\b(?:registerAccessJobs|dueAccessJobs)\s*\(/.test(
          code(text, /\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm),
        ),
      )
      .map(([file]) => file),
  ];
}

function filesOf(folder: string, ending: RegExp): Record<string, string> {
  const at = path.join(root, folder);
  if (!existsSync(at)) return {};
  return Object.fromEntries(
    readdirSync(at, { recursive: true, encoding: "utf8" })
      .filter((file) => ending.test(file))
      .map((file) => `${folder}/${file.replaceAll("\\", "/")}`)
      .filter((file) => file !== "src/server/jobs/access-jobs.ts")
      .map((file) => [file, readFileSync(path.join(root, file), "utf8")]),
  );
}

describe("one way to start them", () => {
  const cron = {
    "ops/cron/x.sh": "for JOB in access-reconcile access-purge; do",
  };
  const worker = { "src/jobs/worker.ts": "await registerAccessJobs(boss);" };

  it("this Lab starts every job in exactly one way", () => {
    const scripts = filesOf("ops/cron", /\.sh$/);
    const sources = {
      ...filesOf("src", /\.tsx?$/),
      ...filesOf("scripts", /\.(ts|mjs)$/),
    };
    for (const name of names)
      expect(startersOf(name, scripts, sources), name).toHaveLength(1);
  });

  it("the cron of the host and a worker together are found, a comment is nobody", () => {
    expect(startersOf("access-purge", cron, worker)).toEqual([
      "ops/cron/x.sh",
      "src/jobs/worker.ts",
    ]);
    expect(
      startersOf(
        "access-purge",
        {
          "ops/cron/x.sh":
            "# access-purge moved to the worker\nfor JOB in old-access-purge; do",
        },
        {
          "src/a.ts": "/* registerAccessJobs(queue) */\n// dueAccessJobs(a, b)",
        },
      ),
    ).toEqual([]);
  });
});
