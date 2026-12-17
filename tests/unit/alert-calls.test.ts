import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { alertCallFindings, alertCalls } from "../../scripts/support/alert-calls.mjs";

/**
 * Block 17 of check-frame (docs/FRAME.md 7b): every call of the server alert
 * client names --check, --environment and --level. Without them a staging
 * failure was filed as a production level 1 alert (LeadLab, 28.11.2026).
 */

const FLAGS = '--check "lab.deploy.staging" --environment staging --level 3';
const findings = (text: string) => alertCallFindings([{ rel: "ops/cron/x.sh", text }]);

describe("alert client calls", () => {
  it("passes a direct call with all three flags", () => {
    expect(findings(`/opt/scripts/alert-mail.sh --key k ${FLAGS} "Subject"\n`)).toEqual([]);
  });

  it("fails a direct call without --environment and --level (the 28.11. case)", () => {
    const out = findings('/opt/scripts/alert-mail.sh --key backup "Backup failed"\n');
    expect(out).toHaveLength(1);
    expect(out[0]).toContain("ops/cron/x.sh:1");
    expect(out[0]).toContain("--check and --environment and --level");
  });

  it("names exactly the missing flag", () => {
    const out = findings(`/opt/scripts/alert-mail.sh --key k --check c --environment staging "S"\n`);
    expect(out[0]).toContain("without --level:");
  });

  it("follows a variable, quoted or braced, assigned in the file", () => {
    const ok = `MAILER=/opt/scripts/alert-mail.sh\n"$MAILER" --key k ${FLAGS} "S"\n\${MAILER} --key k ${FLAGS} "S"\n`;
    expect(findings(ok)).toEqual([]);
    const bad = `local mailer="/opt/scripts/alert-mail.sh"\n[ -x "$mailer" ] || return 0\nprintf x | "$mailer" --key k "S"\n`;
    expect(findings(bad)).toHaveLength(1);
    expect(findings(bad)[0]).toContain(":3:");
  });

  it("holds --resolve and --status calls to the same rule", () => {
    expect(findings('"$ALERT" --key k --resolve "S"\n')).toHaveLength(1);
    expect(findings('/opt/scripts/alert-mail.sh --key k --status\n')).toHaveLength(1);
    expect(findings(`/opt/scripts/alert-mail.sh --key k ${FLAGS} --resolve "S"\n`)).toEqual([]);
    expect(findings(`/opt/scripts/alert-mail.sh --key k ${FLAGS} --status\n`)).toEqual([]);
  });

  it("reads continuation lines and calls after a pipe or in a condition", () => {
    const text = `{ echo a; } | /opt/scripts/alert-mail.sh --key k \\n  ${FLAGS} "S" >/dev/null 2>&1\n`;
    expect(findings(text)).toEqual([]);
    expect(findings('if ! /opt/scripts/alert-mail.sh --key k "S"; then echo no; fi\n')).toHaveLength(1);
  });

  it("does not take a mention, a test or a comment for a call", () => {
    const text = [
      "# calls /opt/scripts/alert-mail.sh --key k",
      'mailer="/opt/scripts/alert-mail.sh"',
      '[ -x "$mailer" ] || exit 0',
      'echo "see /opt/scripts/alert-mail.sh --key k"',
      "",
    ].join("\n");
    expect(alertCalls(text)).toEqual([]);
  });

  it("is not affected by a script that reports through the job frame", () => {
    expect(findings("curl -fsS -X POST http://127.0.0.1:3000/api/v1/worker/x\n")).toEqual([]);
  });
});

describe("check-frame block 17", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });
  const script = path.resolve(__dirname, "..", "..", "scripts", "check-frame.mjs");

  function run(rel: string, text: string) {
    const root = mkdtempSync(path.join(tmpdir(), "frame-alert-"));
    dirs.push(root);
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), text);
    const r = spawnSync(process.execPath, [script, "--root", root], { encoding: "utf8" });
    return `${r.stdout}${r.stderr}`;
  }

  it("flags a script in ops/, scripts/ and docker/", () => {
    for (const rel of ["ops/cron/a.sh", "scripts/b.sh", "docker/c.sh"]) {
      expect(run(rel, '/opt/scripts/alert-mail.sh --key k "S"\n')).toContain(`${rel}:1: call of alert-mail.sh without`);
    }
  });

  it("accepts a compliant script", () => {
    expect(run("ops/cron/a.sh", `/opt/scripts/alert-mail.sh --key k ${FLAGS} "S"\n`)).not.toContain("call of alert-mail.sh");
  });
});

describe("this repo's own scripts", () => {
  it("pass the rule (every shell script in ops/, scripts/ and docker/ that exists, as block 17 reads them)", async () => {
    const { existsSync, readFileSync, readdirSync } = await import("node:fs");
    const root = path.resolve(__dirname, "..", "..");
    const walk = (dir: string): string[] =>
      !existsSync(path.join(root, dir))
        ? []
        : readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) =>
            e.isDirectory() ? (e.name === "node_modules" ? [] : walk(`${dir}/${e.name}`)) : e.name.endsWith(".sh") ? [`${dir}/${e.name}`] : [],
          );
    const files = ["ops", "scripts", "docker"].flatMap(walk).map((rel) => ({ rel, text: readFileSync(path.join(root, rel), "utf8") }));
    expect(alertCallFindings(files)).toEqual([]);
    // Where a script names the client, the reader must see its call (guards the reader itself).
    for (const f of files.filter((x) => /^[^#\n]*alert-mail\.sh/m.test(x.text) && /--check/.test(x.text))) {
      expect(alertCalls(f.text).length, f.rel).toBeGreaterThan(0);
    }
  });
});

describe("block 17: flags passed through a bash array", () => {
  const head = 'MAILER=/opt/scripts/alert-mail.sh\n';
  it("passes an array whose every assignment carries the three flags", () => {
    const text =
      head +
      'DESK=(--check "server.labs.x" --environment "$ENVIRONMENT" --level 2 --after 3)\n' +
      '"$MAILER" --key x "${DESK[@]}" --resolve "ok"\n' +
      'printf "x" | "$MAILER" --key x "${DESK[@]}" "subject"\n';
    expect(alertCalls(text).map((c) => c.missing)).toEqual([[], []]);
  });
  it("still fails when an assignment drops a flag, empties the array or unsets it", () => {
    const emptied = head + 'DESK=(--check c --environment e --level 2)\ngrep -q x "$MAILER" || DESK=()\n"$MAILER" "${DESK[@]}" s\n';
    expect(alertCalls(emptied)[0].missing).toEqual(["--check", "--environment", "--level"]);
    const partial = head + 'DESK=(--check c --level 2)\n"$MAILER" "${DESK[@]}" s\n';
    expect(alertCalls(partial)[0].missing).toHaveLength(3);
    const unset = head + 'DESK=(--check c --environment e --level 2)\nunset DESK\n"$MAILER" "${DESK[@]}" s\n';
    expect(alertCalls(unset)[0].missing).toHaveLength(3);
    const element = head + 'DESK=(--check c --environment e --level 2)\nDESK[1]=--other\n"$MAILER" "${DESK[@]}" s\n';
    expect(alertCalls(element)[0].missing).toHaveLength(3);
    const unknown = head + '"$MAILER" "${OTHER[@]}" s\n';
    expect(alertCalls(unknown)[0].missing).toHaveLength(3);
  });
  it("follows an array built by spreading another array of the same file", () => {
    const text =
      head +
      'DESK_CHECK=(--check "server.labs.x" --environment "$ENVIRONMENT")\n' +
      'DESK=("${DESK_CHECK[@]}" --level 2 --after 3)\n' +
      '"$MAILER" --key x "${DESK[@]}" "subject"\n';
    expect(alertCalls(text).map((c) => c.missing)).toEqual([[]]);
  });
  it("still fails a spread of an array that is changed, assigned twice differently, unknown or circular", () => {
    const tail = 'DESK=("${DESK_CHECK[@]}" --level 2)\n"$MAILER" "${DESK[@]}" s\n';
    const changed = head + 'DESK_CHECK=(--check c --environment e)\nDESK_CHECK[1]=x\n' + tail;
    expect(alertCalls(changed)[0].missing).toHaveLength(3);
    const twice = head + 'DESK_CHECK=(--check c --environment e)\nDESK_CHECK=(--check c)\n' + tail;
    expect(alertCalls(twice)[0].missing).toHaveLength(3);
    const unknown = head + tail;
    expect(alertCalls(unknown)[0].missing).toHaveLength(3);
    const circular = head + 'A=("${B[@]}" --check c)\nB=("${A[@]}" --environment e)\nDESK=("${A[@]}" --level 2)\n"$MAILER" "${DESK[@]}" s\n';
    expect(alertCalls(circular)[0].missing.length).toBeGreaterThan(0);
  });
});
