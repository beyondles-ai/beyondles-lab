import { localJwtActive, readDoorConfig } from "@/lib/platform/door";

/**
 * The mail door switch (docs/FRAME.md 7c, "Loud mail door"). Frame file.
 *
 * `PLATFORM_MAIL_ENABLED` decides whether this server hands mail to the
 * platform mail door:
 *
 *  - unset or empty: the door is ON when address and key of the platform
 *            are set (the behaviour before the switch existed);
 *  - `true`, `1`, `yes`, `on`: the door is on;
 *  - `false`, `0`, `no`, `off`: the door is off;
 *  - `log`   explicit log mode for a staging server or a demo: nothing is
 *            sent, `sendMail` answers `mode: "skipped"` and logs one line
 *            without any address;
 *  - any other value is a configuration error (`invalid`): treated as off,
 *            reported as `off` by `/api/health`, and named (never its
 *            content) by the production deploy.
 *
 * Without platform address or key the door is `not_configured`.
 *
 * What "off" means depends on the process: in production (`NODE_ENV`
 * production and no local session mode) every send FAILS with
 * `MAIL_DOOR_OFF`, so a customer mail is never lost silently; locally and in
 * tests it is skipped. `/api/health` reports the state in one word
 * (`mailDoorState`), and the production deploy stops before the migration
 * when the door is off, unless the Lab declares `mail=no` in
 * `ops/deploy/deploy.conf`.
 *
 * Written as `process.env.PLATFORM_MAIL_ENABLED` on purpose (deployment-env
 * test). Deliberately without `server-only` so pure unit tests load it.
 */

type Env = Record<string, string | undefined>;

export type MailDoorMode = "on" | "off" | "log" | "invalid" | "not_configured";
/** The word `/api/health` reports. Log mode and an invalid value send nothing and report `off`. */
export type MailDoorState = "on" | "off" | "not_configured";

function currentEnv(): Env {
  return {
    ...process.env,
    NODE_ENV: process.env.NODE_ENV,
    PLATFORM_API_URL: process.env.PLATFORM_API_URL,
    PLATFORM_API_KEY: process.env.PLATFORM_API_KEY,
    PLATFORM_MAIL_ENABLED: process.env.PLATFORM_MAIL_ENABLED,
  };
}

const ON_VALUES = new Set(["true", "1", "yes", "on"]);
const OFF_VALUES = new Set(["false", "0", "no", "off"]);

export function mailDoorMode(env: Env = currentEnv()): MailDoorMode {
  if (!readDoorConfig(env)) return "not_configured";
  const value = (env.PLATFORM_MAIL_ENABLED ?? "").trim().toLowerCase();
  if (value === "" || ON_VALUES.has(value)) return "on";
  if (OFF_VALUES.has(value)) return "off";
  if (value === "log") return "log";
  return "invalid";
}

export function mailDoorState(env: Env = currentEnv()): MailDoorState {
  const mode = mailDoorMode(env);
  return mode === "log" || mode === "invalid" ? "off" : mode;
}

/** A production process where a mail that is not sent must fail loudly. */
export function mailMustSend(env: Env = currentEnv()): boolean {
  return (env.NODE_ENV ?? "").trim().toLowerCase() === "production" && !localJwtActive(env);
}
