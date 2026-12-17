import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

/**
 * The production deploy (docs/FRAME.md 7, "Deploys"): a Lab that sends mail
 * never goes live with the mail door off, and every service listed in
 * ops/deploy/deploy.conf is built, started and must be healthy. The gate runs
 * before the build and the migration, and its line names settings only.
 */

const root = path.resolve(__dirname, "..", "..");
const script = () => readFileSync(path.join(root, "ops", "deploy", "production-deploy.sh"), "utf8");

const runBash = (body: string) =>
  spawnSync("bash", ["-s"], { input: `export PATH="/usr/bin:/bin:$PATH"\n${body}\n`, encoding: "utf8" });
const bashWorks = (() => {
  let works: boolean | undefined;
  return () => (works ??= runBash("echo ok").stdout?.trim() === "ok");
})();

/** Runs the script once with the given .env and deploy.conf; prints rc, docker calls and the log. */
function harness(env: string, conf: string, health = '{"status":"ok","access":"ok","mail":"on"}'): string {
  return [
    'T="$(mktemp -d)"',
    'mkdir -p "$T/bin" "$T/scripts" "$T/repo/ops/deploy" "$T/backups"',
    "cat > \"$T/deploy.sh\" <<'__SCRIPT_EOF__'",
    script(),
    "__SCRIPT_EOF__",
    'sed -i -e "s#/opt/scripts/#$T/scripts/#g" -e "s#^REPO=\\"[^\\"]*\\"#REPO=\\"$T/repo\\"#" ' +
      '-e "s#^LOG=\\"[^\\"]*\\"#LOG=\\"$T/deploy.log\\"#" -e "s#^BACKUPS=\\"[^\\"]*\\"#BACKUPS=\\"$T/backups\\"#" "$T/deploy.sh"',
    `printf '%s' '${env}' > "$T/repo/.env"`,
    `printf '%s' '${conf}' > "$T/repo/ops/deploy/deploy.conf"`,
    'printf "#!/bin/bash\\nexit 0\\n" > "$T/scripts/pre-deploy-dump.sh"',
    'printf "#!/bin/bash\\nexit 0\\n" > "$T/bin/sleep"',
    'printf "#!/bin/bash\\ncase \\"\\$1\\" in rev-parse) echo abcd ;; esac\\nexit 0\\n" > "$T/bin/git"',
    "cat > \"$T/bin/docker\" <<'__STUB__'",
    "#!/bin/bash",
    'echo "$*" >> "$STUB_DIR/docker.log"',
    'case " $* " in',
    '  *" config --services "*) printf "postgres\\napp\\ntoolchain\\nworker\\n" ;;',
    '  *" ps "*) echo healthy ;;',
    "esac",
    "exit 0",
    "__STUB__",
    "cat > \"$T/bin/curl\" <<'__STUB__'",
    "#!/bin/bash",
    `case " $* " in *" -sf "*) exit 0 ;; *) echo '${health}' ;; esac`,
    "__STUB__",
    'chmod +x "$T/bin/"* "$T/scripts/"*',
    'export STUB_DIR="$T" PATH="$T/bin:$PATH"; : > "$T/docker.log"',
    'env -u PLATFORM_MAIL_ENABLED -u PLATFORM_API_URL -u PLATFORM_API_KEY bash "$T/deploy.sh" >/dev/null 2>&1; echo "rc=$?"',
    'echo "migrate=$(grep -c "migrate deploy" "$T/docker.log") builds=$(grep -c " build " "$T/docker.log")"',
    'grep -E "build app|up -d app" "$T/docker.log"',
    'cat "$T/deploy.log"',
    'rm -rf "$T"',
  ].join("\n");
}

const DOOR = "PLATFORM_API_URL=https://door.internal.test\nPLATFORM_API_KEY=secret-key-value\n";

describe("production deploy: loud mail door and listed services", () => {
  it("stops before build and migration when the mail door is off, naming settings only", { timeout: 60_000 }, () => {
    if (!bashWorks()) return; // no bash on this machine
    for (const env of [
      `${DOOR}PLATFORM_MAIL_ENABLED=false\n`,
      `${DOOR}PLATFORM_MAIL_ENABLED=off\n`,
      `${DOOR}PLATFORM_MAIL_ENABLED=log\n`,
      "PLATFORM_MAIL_ENABLED=true\n",
      "",
    ]) {
      const out = runBash(harness(env, "services=\nmail=yes\n")).stdout;
      expect(out, env).toContain("rc=1");
      expect(out).toContain("migrate=0 builds=0");
      expect(out).toContain("MAIL DOOR OFF");
      expect(out).not.toMatch(/door\.internal|secret-key-value/);
    }
  });

  it("stops on an unknown switch value, naming the setting but never its content", { timeout: 60_000 }, () => {
    if (!bashWorks()) return; // no bash on this machine
    const out = runBash(harness(`${DOOR}PLATFORM_MAIL_ENABLED=secret-typo\n`, "services=\nmail=yes\n")).stdout;
    expect(out).toContain("rc=1");
    expect(out).toContain("migrate=0 builds=0");
    expect(out).toContain("PLATFORM_MAIL_ENABLED");
    expect(out).not.toMatch(/secret-typo|door\.internal|secret-key-value/);
  });

  it("door configured, switch unset: the deploy proceeds and health must say mail on", { timeout: 60_000 }, () => {
    if (!bashWorks()) return; // no bash on this machine
    const unset = runBash(harness(DOOR, "services=\nmail=yes\n")).stdout;
    expect(unset).toContain("rc=0");
    expect(unset).toContain("migrate=1 builds=1");
    const notOn = runBash(harness(DOOR, "services=\nmail=yes\n", '{"status":"ok","access":"ok","mail":"off"}')).stdout;
    expect(notOn).toContain("rc=1");
    expect(notOn).toContain("MAIL DOOR NOT ON");
  });

  it("held back on purpose: explicit off or log plus PLATFORM_MAIL_OFF_ON_PURPOSE=yes proceeds, and health must say off", { timeout: 60_000 }, () => {
    if (!bashWorks()) return; // no bash on this machine
    const offHealth = '{"status":"ok","access":"ok","mail":"off"}';
    for (const value of ["false", "log"]) {
      const held = runBash(harness(`${DOOR}PLATFORM_MAIL_ENABLED=${value}\nPLATFORM_MAIL_OFF_ON_PURPOSE=yes\n`, "services=\nmail=yes\n", offHealth)).stdout;
      expect(held, value).toContain("rc=0");
      expect(held).toContain("migrate=1 builds=1");
      expect(held).toContain("OFF ON PURPOSE");
      expect(held).toContain("[mail door] off on purpose");
    }
    // The running app sends although the server says it holds mail back.
    const sends = runBash(harness(`${DOOR}PLATFORM_MAIL_ENABLED=false\nPLATFORM_MAIL_OFF_ON_PURPOSE=yes\n`, "services=\nmail=yes\n")).stdout;
    expect(sends).toContain("rc=1");
    expect(sends).toContain("MAIL DOOR NOT OFF");
    // Not an excuse for a typo, a missing switch or any other word than yes.
    for (const env of [
      `${DOOR}PLATFORM_MAIL_ENABLED=secret-typo\nPLATFORM_MAIL_OFF_ON_PURPOSE=yes\n`,
      `${DOOR}PLATFORM_MAIL_ENABLED=false\nPLATFORM_MAIL_OFF_ON_PURPOSE=maybe\n`,
      `PLATFORM_MAIL_OFF_ON_PURPOSE=yes\n`,
    ]) {
      const out = runBash(harness(env, "services=\nmail=yes\n", offHealth)).stdout;
      expect(out, env).toContain("rc=1");
      expect(out).toContain("migrate=0 builds=0");
    }
    // With the switch unset the door is on; the extra line changes nothing.
    const on = runBash(harness(`${DOOR}PLATFORM_MAIL_OFF_ON_PURPOSE=yes\n`, "services=\nmail=yes\n")).stdout;
    expect(on).toContain("rc=0");
    expect(on).toContain("[mail door] on");
  });

  it("goes on with mail=no, and with the door on builds, starts and checks every listed service", { timeout: 60_000 }, () => {
    if (!bashWorks()) return; // no bash on this machine
    const noMail = runBash(harness(DOOR, "services=\nmail=no\n", '{"status":"ok","access":"ok","mail":"off"}')).stdout;
    expect(noMail).toContain("rc=0");
    const on = runBash(harness(`${DOOR}PLATFORM_MAIL_ENABLED=true\n`, "services=worker\nmail=yes\n")).stdout;
    expect(on).toContain("rc=0");
    expect(on).toContain("migrate=1 builds=1");
    expect(on).toMatch(/build app toolchain worker/);
    expect(on).toMatch(/up -d app worker/);
    expect(on).toContain("[service] worker healthy");
  });

  it("fails when the running app reports the mail door not on, or a listed service is unknown", { timeout: 60_000 }, () => {
    if (!bashWorks()) return; // no bash on this machine
    const off = runBash(harness(`${DOOR}PLATFORM_MAIL_ENABLED=true\n`, "mail=yes\n", '{"status":"ok","access":"ok","mail":"off"}')).stdout;
    expect(off).toContain("rc=1");
    expect(off).toContain("MAIL DOOR NOT ON");
    const typo = runBash(harness(`${DOOR}PLATFORM_MAIL_ENABLED=true\n`, "services=wroker\n")).stdout;
    expect(typo).toContain("rc=1");
    expect(typo).toContain("migrate=0 builds=0");
    expect(typo).toContain("deploy.conf names 'wroker'");
  });

  it("stops before the dump and the migration when a required setting is missing or empty, naming it only", { timeout: 60_000 }, () => {
    if (!bashWorks()) return; // no bash on this machine
    const conf = "services=\nmail=yes\nrequire=LAB_REQUIRED_ONE,LAB_REQUIRED_TWO\n";
    for (const env of [
      `${DOOR}LAB_REQUIRED_ONE=one-secret-value\n`,
      `${DOOR}LAB_REQUIRED_ONE=one-secret-value\nLAB_REQUIRED_TWO=\n`,
      `${DOOR}LAB_REQUIRED_ONE=one-secret-value\nLAB_REQUIRED_TWO=""\n`,
    ]) {
      const out = runBash(harness(env, conf)).stdout;
      expect(out, env).toContain("rc=1");
      expect(out).toContain("migrate=0 builds=0");
      expect(out).not.toContain("[safety dump");
      expect(out).toContain("REQUIRED SETTING MISSING: LAB_REQUIRED_TWO");
      expect(out).not.toContain("LAB_REQUIRED_ONE is missing");
      expect(out).not.toMatch(/one-secret-value|door\.internal|secret-key-value/);
    }
  });

  it("proceeds when every required setting has a value, and never prints a value", { timeout: 60_000 }, () => {
    if (!bashWorks()) return; // no bash on this machine
    const env = `${DOOR}LAB_REQUIRED_ONE=one-secret-value\nLAB_REQUIRED_TWO="two-secret-value"\n`;
    const out = runBash(harness(env, "services=\nmail=yes\nrequire=LAB_REQUIRED_ONE, LAB_REQUIRED_TWO\n")).stdout;
    expect(out).toContain("rc=0");
    expect(out).toContain("migrate=1 builds=1");
    expect(out).not.toMatch(/one-secret-value|two-secret-value|REQUIRED SETTING MISSING/);
  });

  it("the script is valid bash", () => {
    const check = spawnSync("bash", ["-n"], { input: script(), encoding: "utf8" });
    if (check.error) return; // no bash on this machine
    expect(check.status, check.stderr).toBe(0);
  });
});
