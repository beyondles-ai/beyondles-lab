/**
 * The doors of this Lab to the outside, played at the network and counted: the
 * mail door and the AI door of the platform, and The Brain. For the proof "it
 * was due, and nothing was sent":
 *
 *   const outside = playOutside();
 *   vi.stubGlobal("fetch", outside.fetch);   // or hand it to the function
 *   const due = await remindersDue();        // the job's own count
 *   await runReminders();
 *   expectDueButSilent(outside, due);
 *
 * A door is known by the address in the settings (`PLATFORM_API_URL`,
 * `BRAIN_API_URL`) AND its path. Everything else is refused, so no test ever
 * reaches the network. A second player can take the rest, for example
 * `playPlatform` of the leak suite: `playOutside({}, played.fetch)`.
 */

export type OutsideDoor = "mail" | "ai" | "brain";

export interface OutsideMail {
  /** The addresses in `to`, separated by a comma and a space. */
  to: string;
  subject: string;
  idempotencyKey: string | null;
  /** The addresses in `cc` and `bcc`. Not there when the mail has none. */
  copies?: string[];
}

export interface OutsideCall {
  host: string;
  path: string;
  method: string;
}

export interface Outside {
  fetch: typeof fetch;
  /** One line per call of the mail door, also for a repeat and for one that failed. */
  mails: OutsideMail[];
  /** Every other call: host and path, no body. */
  calls: OutsideCall[];
  /** Those of `calls` nobody answered. Code that never throws hides them from a test. */
  refused: OutsideCall[];
  /** The next call of this door gets this answer, once per `failNext`. */
  failNext(door: OutsideDoor, status: number): void;
}

type Answer = (request: Request) => Promise<Response>;

const good = (data: unknown) => Response.json({ success: true, data });

/** What a door says when the test does not care. `null` = the test has to say it. */
const DEFAULTS: Record<
  OutsideDoor,
  (path: string, body: Record<string, unknown>) => Response | null
> = {
  mail: () =>
    good({
      messageId: "00000000-0000-4000-8000-000000000001",
      mode: "platform",
    }),
  ai: (path, body) =>
    path === "/api/llm/complete" && body.stream !== true
      ? good({ text: "An answer.", model: "m", provider: "p", usage: {} })
      : null,
  brain: (path) =>
    path === "/api/memory/forget"
      ? good({ deleted: 0 })
      : path === "/api/memory/remember"
        ? good({
            id: "entry-1",
            brainId: "brain-1",
            brainKind: "personal",
            status: "created",
            reviewState: "confirmed",
          })
        : null,
};

/** The path below one of the two addresses in the settings, or `null` for every other host. */
function pathBelow(setting: string | undefined, url: URL): string | null {
  if (!setting?.trim() || url.username !== "" || url.password !== "")
    return null;
  const base = new URL(setting.trim());
  const start = base.pathname.replace(/\/+$/, "");
  return url.origin === base.origin && url.pathname.startsWith(`${start}/`)
    ? url.pathname.slice(start.length)
    : null;
}

function addressesOf(list: unknown): string[] {
  return Array.isArray(list)
    ? list.map((one: unknown) =>
        String((one as { email?: unknown } | null)?.email ?? one),
      )
    : [];
}

/** Calls that only ask, or that a job makes about itself. Every other call is something sent. */
const onlyAsks = new WeakSet<OutsideCall>();

/**
 * `answers`: what a door says instead of its default. `rest`: who answers what
 * is none of the three doors; it gets the call exactly as it came. Everything
 * nobody knows is refused, so no test ever reaches the network.
 */
export function playOutside(
  answers: Partial<Record<OutsideDoor, Answer>> = {},
  rest?: typeof fetch,
): Outside {
  const mails: OutsideMail[] = [];
  const calls: OutsideCall[] = [];
  const refused: OutsideCall[] = [];
  const failures: Record<OutsideDoor, number[]> = {
    mail: [],
    ai: [],
    brain: [],
  };

  const play: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    // `Request` takes no address with a user name; such a call is counted and refused too.
    const address = new URL(url);
    address.username = address.password = "";
    const request = new Request(
      input instanceof Request ? input.clone() : address,
      init,
    );
    const method = request.method.toUpperCase();
    const platform = pathBelow(process.env.PLATFORM_API_URL, url);
    const memory = pathBelow(process.env.BRAIN_API_URL, url);
    const text = await request.clone().text();
    const body = (): Record<string, unknown> => {
      try {
        const read: unknown = JSON.parse(text);
        return typeof read === "object" && read !== null
          ? (read as Record<string, unknown>)
          : {};
      } catch {
        return {};
      }
    };

    const door: OutsideDoor | null =
      platform === "/api/mail/send" && method === "POST"
        ? "mail"
        : platform !== null &&
            /^\/api\/(llm\/|media\/|embeddings$)/.test(platform)
          ? "ai"
          : memory?.startsWith("/api/memory/")
            ? "brain"
            : null;

    const call = { host: url.host, path: url.pathname, method };
    if (door === "mail") {
      const { to, cc, bcc, subject, idempotencyKey } = body();
      const copies = [...addressesOf(cc), ...addressesOf(bcc)];
      mails.push({
        to: addressesOf(to).join(", "),
        subject: typeof subject === "string" ? subject : "",
        idempotencyKey:
          typeof idempotencyKey === "string" ? idempotencyKey : null,
        ...(copies.length > 0 ? { copies } : {}),
      });
    } else {
      calls.push(call);
      if (
        method === "GET" ||
        method === "HEAD" ||
        platform === "/api/on-behalf/token" ||
        platform === "/api/v1/ops/report"
      )
        onlyAsks.add(call);
    }

    if (door !== null) {
      const status = failures[door].shift();
      if (status !== undefined)
        return Response.json(
          { success: false, error: { code: `HTTP_${status}`, message: "no" } },
          { status },
        );
      const answer =
        (await answers[door]?.(request)) ??
        DEFAULTS[door]((door === "brain" ? memory : platform) ?? "", body());
      if (answer !== null) return answer;
      refused.push(call);
      throw new Error(
        `outside: ${method} ${call.path} has no default answer, hand one in as answers.${door}`,
      );
    }
    // The Brain is reached with a token the platform gives out for it.
    if (
      platform === "/api/on-behalf/token" &&
      method === "POST" &&
      body().audience === "brain"
    )
      return good({
        token: "a-token-for-the-brain",
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      });
    if (rest !== undefined) return rest(input, init);
    refused.push(call);
    throw new Error(
      `outside: nobody plays ${method} ${call.host}${call.path}, and no test reaches the network`,
    );
  };

  return {
    fetch: play,
    mails,
    calls,
    refused,
    failNext(door, status) {
      if (!Number.isInteger(status) || status < 400 || status > 599)
        throw new Error("outside: a failure has a status from 400 to 599");
      failures[door].push(status);
    },
  };
}

/**
 * Something was due and nothing went out. `due` is the number the Lab's own
 * query gives, taken before the run: red if nothing was due, because a test
 * that proves nothing must not be green.
 *
 * Red for every mail and for every call that does more than ask: a paid AI
 * call, a write to The Brain, a notification, and also a call that was refused
 * here and swallowed by the code. `expected` names other calls this case is
 * right to make; a mail and a refused call are never right.
 */
export function expectDueButSilent(
  outside: Outside,
  due: number,
  expected: (call: OutsideCall) => boolean = () => false,
): void {
  if (!Number.isInteger(due) || due < 1)
    throw new Error(
      `nothing was due (${due}), so silence proves nothing: set the case up so that something would go out`,
    );
  const sent = [
    ...outside.mails.map(
      (mail) => `mail to ${[mail.to, ...(mail.copies ?? [])].join(", ")}`,
    ),
    ...outside.calls
      .filter(
        (call) =>
          outside.refused.includes(call) ||
          !(onlyAsks.has(call) || expected(call)),
      )
      .map(
        (call) =>
          `${call.method} ${call.host}${call.path}${outside.refused.includes(call) ? " (refused)" : ""}`,
      ),
  ];
  if (sent.length > 0)
    throw new Error(
      `${due} due, and it should have stayed silent. Sent: ${sent.join("; ")}`,
    );
}
