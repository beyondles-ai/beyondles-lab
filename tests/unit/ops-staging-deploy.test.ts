import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

/**
 * The staging watcher (cron, every 2 minutes) runs `git reset --hard` BEFORE
 * build, migrate, app up and the health checks. If HEAD alone decides "already
 * deployed", a failed deploy is never retried (the next tick sees HEAD ==
 * origin/develop) and its alert is "resolved" two minutes later although
 * staging is still old or half-migrated. A marker written only after a
 * successful deploy decides instead. The alert is resolved only when staging is
 * proven current (a real deploy, or an idle tick whose marker equals
 * origin/develop), never on a busy lock or a missing repo.
 */

const root = path.resolve(__dirname, "..", "..");
const script = () => readFileSync(path.join(root, "ops", "deploy", "staging-auto-deploy.sh"), "utf8");

// Via stdin: a Windows path means nothing to a WSL bash. /usr/bin first.
const runBash = (body: string) =>
  spawnSync("bash", ["-s"], { input: `export PATH="/usr/bin:/bin:$PATH"\n${body}\n`, encoding: "utf8" });
const bashWorks = (() => {
  let works: boolean | undefined;
  return () => (works ??= runBash("echo ok").stdout?.trim() === "ok");
})();

/**
 * Copies the script into a temp dir, points REPO/LOG/LOCK/MARK and the mailer
 * there, puts stub git/docker/curl/flock first on PATH and runs `ticks`
 * (a bash snippet calling `tick <build-rc>`; each tick prints its exit code).
 */
function harness(ticks: string): string {
  return [
    'T="$(mktemp -d)"',
    'mkdir -p "$T/bin" "$T/scripts" "$T/repo/.git" "$T/state"',
    "cat > \"$T/deploy.sh\" <<'__STAGING_SCRIPT_EOF__'",
    script(),
    "__STAGING_SCRIPT_EOF__",
    'sed -i -e "s#/opt/scripts/#$T/scripts/#g" -e "s#^REPO=\\"[^\\"]*\\"#REPO=\\"$T/repo\\"#" ' +
      '-e "s#^LOG=\\"[^\\"]*\\"#LOG=\\"$T/deploy.log\\"#" -e "s#^LOCK=\\"[^\\"]*\\"#LOCK=\\"$T/deploy.lock\\"#" ' +
      '-e "s#/var/lib/beyondles-autodeploy#$T/state#g" "$T/deploy.sh"',
    // mailer: one line per call with its arguments
    'printf \'#!/bin/bash\ncat >/dev/null\necho "$*" >> "%s/mail.log"\n\' "$T" > "$T/scripts/alert-mail.sh"',
    // git: HEAD in $T/local, origin/develop in $T/remote, reset copies it over
    "cat > \"$T/bin/git\" <<'__STUB__'",
    "#!/bin/bash",
    'case "$1" in',
    '  fetch) exit "$(cat "$STUB_DIR/fetch_rc")" ;;',
    '  rev-parse) if [ "$2" = "--short" ]; then cat "$STUB_DIR/local"; elif [ "$2" = "@" ]; then cat "$STUB_DIR/local"; else cat "$STUB_DIR/remote"; fi ;;',
    '  reset) cp "$STUB_DIR/remote" "$STUB_DIR/local" ;;',
    "esac",
    "__STUB__",
    // docker: build fails with $T/build_rc, postgres always healthy
    "cat > \"$T/bin/docker\" <<'__STUB__'",
    "#!/bin/bash",
    'echo "$*" >> "$STUB_DIR/docker.log"',
    'case " $* " in',
    '  *" build "*) exit "$(cat "$STUB_DIR/build_rc")" ;;',
    '  *" ps postgres "*) echo healthy ;;',
    '  *" config --services "*) printf "postgres\\napp\\ntoolchain\\nworker\\n" ;;',
    '  *" ps worker "*) cat "$STUB_DIR/worker_health" 2>/dev/null || echo healthy ;;',
    "esac",
    "exit 0",
    "__STUB__",
    "cat > \"$T/bin/curl\" <<'__STUB__'",
    "#!/bin/bash",
    'case " $* " in *" -sf "*) exit 0 ;; *) echo \'{"status":"ok","access":"ok"}\' ;; esac',
    "__STUB__",
    'printf \'#!/bin/bash\nexit "$(cat "%s/flock_rc")"\n\' "$T" > "$T/bin/flock"',
    'printf "#!/bin/bash\\nexit 0\\n" > "$T/bin/sleep"',
    'chmod +x "$T/bin/"* "$T/scripts/alert-mail.sh"',
    'export STUB_DIR="$T" PATH="$T/bin:$PATH"',
    'echo aaaa > "$T/local"; echo bbbb > "$T/remote"; echo 0 > "$T/flock_rc"; echo 0 > "$T/fetch_rc"',
    'tick() { echo "$1" > "$T/build_rc"; : > "$T/mail.log"; : > "$T/docker.log"; bash "$T/deploy.sh"; local rc=$?;',
    '  local builds; builds=$(grep -c " build " "$T/docker.log");',
    '  local resolves; resolves=$(grep -c -- "--resolve" "$T/mail.log");',
    '  local mails; mails=$(grep -c . "$T/mail.log");',
    '  echo "rc=$rc builds=$builds mails=$mails resolves=$resolves mark=$(cat "$T/state/"* 2>/dev/null)"; }',
    ticks,
    'rm -rf "$T"',
  ].join("\n");
}

describe("staging auto-deploy starts every listed service (ops/deploy/deploy.conf)", () => {
  it("builds, starts and health-checks a listed worker, and fails loudly when it is not healthy or not in compose", { timeout: 120_000 }, () => {
    if (!bashWorks()) return; // no bash on this machine
    const run = runBash(
      harness(
        [
          'mkdir -p "$T/repo/ops/deploy"; printf "services=worker # the jobs loop\\nmail=yes\\n" > "$T/repo/ops/deploy/deploy.conf"',
          "tick 0",
          'grep -c "build app toolchain worker" "$T/docker.log"; grep -c "up -d app worker" "$T/docker.log"',
          'rm -f "$T/state/"*; echo starting > "$T/worker_health"; tick 0',
          'grep -c "SERVICE NOT HEALTHY: worker" "$T/deploy.log"',
          'rm -f "$T/worker_health" "$T/state/"*; printf "services=wroker\\n" > "$T/repo/ops/deploy/deploy.conf"; tick 0',
          "grep -c \"deploy.conf names 'wroker'\" \"$T/deploy.log\"",
        ].join("\n"),
      ),
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout.trim().split("\n")).toEqual([
      "rc=0 builds=1 mails=1 resolves=1 mark=bbbb",
      "1",
      "1",
      "rc=1 builds=1 mails=1 resolves=0 mark=",
      "1",
      "rc=1 builds=0 mails=1 resolves=0 mark=",
      "1",
    ]);
  });
});

describe("staging auto-deploy and required settings (deploy.conf require=)", () => {
  it("logs a missing required setting by name and goes on, never printing a value", { timeout: 60_000 }, () => {
    if (!bashWorks()) return; // no bash on this machine
    const run = runBash(
      harness(
        [
          'mkdir -p "$T/repo/ops/deploy"; printf "services=\\nmail=yes\\nrequire=LAB_REQUIRED_ONE,LAB_REQUIRED_TWO\\n" > "$T/repo/ops/deploy/deploy.conf"',
          "printf 'LAB_REQUIRED_ONE=one-secret-value\\nLAB_REQUIRED_TWO=\"\"\\n' > \"$T/repo/.env\"",
          "tick 0",
          'grep -c "LAB_REQUIRED_TWO is missing" "$T/deploy.log"',
          'grep -c "LAB_REQUIRED_ONE is missing" "$T/deploy.log"',
          'grep -c "one-secret-value" "$T/deploy.log"',
        ].join("\n"),
      ),
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout.trim().split("\n")).toEqual(["rc=0 builds=1 mails=1 resolves=1 mark=bbbb", "1", "0", "0"]);
  });
});

describe("staging auto-deploy retries a failed deploy", () => {
  it("rebuilds the same commit until it succeeds and resolves the alert only after a real deploy", { timeout: 60_000 }, () => {
    if (!bashWorks()) return; // no bash on this machine
    const run = runBash(
      harness(
        [
          "tick 1", // new commit, build fails -> alert
          "tick 1", // same commit: must be rebuilt, alert must stay open
          "tick 0", // build works -> marker, alert resolved
          "tick 0", // idle on the deployed commit -> --resolve (a no-op unless an alert is open)
          'echo 1 > "$T/flock_rc"; tick 0', // lock busy -> nothing
        ].join("\n"),
      ),
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout.trim().split("\n")).toEqual([
      "rc=1 builds=1 mails=1 resolves=0 mark=",
      "rc=1 builds=1 mails=1 resolves=0 mark=",
      "rc=0 builds=1 mails=1 resolves=1 mark=bbbb",
      "rc=0 builds=0 mails=1 resolves=1 mark=bbbb",
      "rc=0 builds=0 mails=0 resolves=0 mark=bbbb",
    ]);
  });

  it("clears an alert that was not about the deploy itself once staging is proven current", { timeout: 120_000 }, () => {
    if (!bashWorks()) return; // no bash on this machine
    const run = runBash(
      harness(
        [
          "tick 0", // deploy works -> marker
          'echo 1 > "$T/fetch_rc"; tick 0', // GitHub down -> alert (no fetch guard installed)
          'echo 0 > "$T/fetch_rc"; tick 0', // GitHub back, nothing new -> all-clear
          'echo 1 > "$T/fetch_rc"; rm -f "$T/state/"*; tick 1', // alert, then no marker:
          'echo 0 > "$T/fetch_rc"; tick 1', // the failed deploy is retried, alert stays open
        ].join("\n"),
      ),
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout.trim().split("\n")).toEqual([
      "rc=0 builds=1 mails=1 resolves=1 mark=bbbb",
      "rc=1 builds=0 mails=1 resolves=0 mark=bbbb",
      "rc=0 builds=0 mails=1 resolves=1 mark=bbbb",
      "rc=1 builds=0 mails=1 resolves=0 mark=",
      "rc=1 builds=1 mails=1 resolves=0 mark=",
    ]);
  });

  it("decides 'already deployed' by the success marker, not by HEAD", () => {
    const text = script();
    expect(text).not.toMatch(/\[ "\$LOCAL" = "\$REMOTE" \] && exit 0/);
    expect(text).toMatch(/^MARK="\/var\/lib\/beyondles-autodeploy\/[a-z]+-staging-deployed"$/m);
    expect(text).toMatch(/\[ -f "\$MARK" \] && \[ "\$\(cat "\$MARK"\)" = "\$REMOTE" \]/);
    // written after "deploy OK", the last step of the deploy block
    expect(text.indexOf('echo "$REMOTE" > "$MARK"')).toBeGreaterThan(text.indexOf("deploy OK"));
  });

  it("resolves only when staging is proven current and no longer claims an aborted deploy left staging untouched", () => {
    const text = script();
    expect(text).toMatch(/elif \[ "\$\{CURRENT:-0\}" = 1 \]; then\n\s*"\$mailer" --key "\$name" --check "examplelab\.deploy\.staging" --environment staging --level 3 --resolve/);
    expect(text).toMatch(/\[ "\$\(cat "\$MARK"\)" = "\$REMOTE" \]; then CURRENT=1; exit 0; fi/);
    expect(text).not.toContain("nothing was half-rolled-out");
    expect(text).toContain("--min-interval 3600");
  });

  it("the script is valid bash", { timeout: 30_000 }, () => {
    const check = spawnSync("bash", ["-n"], { input: script(), encoding: "utf8" });
    if (check.error) return; // no bash on this machine
    expect(check.status, check.stderr).toBe(0);
  });
});
