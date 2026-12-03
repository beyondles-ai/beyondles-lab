import { localJwtActive, readDoorConfig } from "@/lib/platform/door";

/**
 * The mail door switch (docs/FRAME.md 7c, "Loud mail door"). Frame file.
 *
 * `PLATFORM_MAIL_ENABLED` decides whether this server hands mail to the
 * platform mail door:
 *
 *  - `true`  the door is on (when address and key of the platform are set);
 *  - `log`   explicit log mode for a staging server or a demo: nothing is
 *            sent, `sendMail` answers `mode: "skipped"` and logs one line
 *            without any address;
 *  - anything else, also unset: the door is off.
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

export type MailDoorMode = "on" | "off" | "log" | "not_configured";
/** The word `/api/health` reports. Log mode sends nothing and reports `off`. */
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

export function mailDoorMode(env: Env = currentEnv()): MailDoorMode {
  if (!readDoorConfig(env)) return "not_configured";
  const value = (env.PLATFORM_MAIL_ENABLED ?? "").trim().toLowerCase();
  if (value === "true") return "on";
  if (value === "log") return "log";
  return "off";
}

export function mailDoorState(env: Env = currentEnv()): MailDoorState {
  const mode = mailDoorMode(env);
  return mode === "log" ? "off" : mode;
}

/** A production process where a mail that is not sent must fail loudly. */
export function mailMustSend(env: Env = currentEnv()): boolean {
  return (env.NODE_ENV ?? "").trim().toLowerCase() === "production" && !localJwtActive(env);
}
