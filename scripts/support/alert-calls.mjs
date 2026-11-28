/**
 * Block 17 of check-frame (docs/FRAME.md 7b, alerting template 2026-11-28):
 * every call of the server alert client in a shell script of the Lab names
 * its check, its environment and its level.
 *
 * `/opt/scripts/alert-mail.sh` files an alert at the platform's reporting
 * desk. Without `--environment` it cannot tell staging from production and
 * without `--level` it files level 1, so a staging failure became a
 * production level 1 alert (LeadLab, 28.11.2026). The rule holds for every
 * call, also a `--resolve` or `--status` one: it must carry the same three
 * flags, or it resolves or reads a different check than the one it means.
 *
 * A script that reports through the Lab's own job frame (`runJob`, `reportOps`)
 * never calls the client and is not affected.
 *
 * Text rules on purpose (no shell parser here): a call is a command whose
 * first word is `alert-mail.sh` (any path) or a variable assigned that path
 * in the same file (or one of the usual names MAILER, ALERT, ...).
 */

export const ALERT_FLAGS = ["--check", "--environment", "--level"];

const CLIENT = String.raw`(?:[\w./~{}$-]*\/)?alert-mail\.sh`;
const USUAL_VARIABLES = ["mailer", "mail", "alert", "alert_mail", "alertmail", "alert_mailer", "alerter"];

/** Logical lines of a shell script: continuation lines joined, comment lines dropped. */
export function shellCommandLines(text) {
  const out = [];
  let buffer = "";
  let start = 0;
  text.split("\n").forEach((raw, i) => {
    const line = raw.replace(/\r$/, "");
    if (buffer === "") start = i + 1;
    if (buffer === "" && /^\s*#/.test(line)) return;
    if (line.endsWith("\\")) {
      buffer += `${line.slice(0, -1)} `;
      return;
    }
    out.push({ line: start, text: buffer + line });
    buffer = "";
  });
  if (buffer !== "") out.push({ line: start, text: buffer });
  return out;
}

/** Splits at `|`, `||`, `&&`, `;` and `&` outside quotes. */
export function commandSegments(text) {
  const segments = [];
  let current = "";
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === "\\" && quote === '"') {
        current += c + (text[++i] ?? "");
        continue;
      }
      if (c === quote) quote = "";
      current += c;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      current += c;
    } else if (c === "#" && (i === 0 || /\s/.test(text[i - 1]))) {
      break;
    } else if (c === ">" || c === "<") {
      // Redirections such as `>/dev/null 2>&1`: the `&` is not a separator.
      current += c;
      if (text[i + 1] === "&") current += text[++i];
    } else if (c === "|" || c === "&" || c === ";") {
      if (text[i + 1] === c) i++;
      segments.push(current);
      current = "";
    } else {
      current += c;
    }
  }
  segments.push(current);
  return segments.map((s) => s.trim()).filter(Boolean);
}

/** Variable names that hold the path of the alert client in this script. */
export function alertClientVariables(text) {
  const names = new Set(USUAL_VARIABLES);
  const assignment = new RegExp(String.raw`^\s*(?:(?:local|readonly|export|declare)\s+(?:-\w+\s+)?)?([A-Za-z_]\w*)=["']?${CLIENT}`, "gm");
  for (const m of text.matchAll(assignment)) names.add(m[1].toLowerCase());
  return names;
}

/** Strips words that come before the command itself (`if`, `!`, `sudo`, `bash` ...). */
function commandStart(segment) {
  let rest = segment;
  for (;;) {
    const next = rest.replace(/^(?:if|then|else|elif|do|while|until|!|\{|\(|\$\(|sudo|command|exec|nohup|bash|sh|timeout\s+\d+\w*|env(?:\s+\w+=\S*)*)\s+/, "");
    if (next === rest) return rest;
    rest = next;
  }
}

/** The calls of the alert client in one script: `{ line, flags missing }`. */
export function alertCalls(text) {
  const variables = alertClientVariables(text);
  const direct = new RegExp(String.raw`^["']?${CLIENT}["']?(?:\s|$)`);
  const calls = [];
  for (const { line, text: logical } of shellCommandLines(text)) {
    for (const segment of commandSegments(logical)) {
      const start = commandStart(segment);
      const variable = /^["']?\$(?:\{(\w+)\}|(\w+))["']?(?:\s|$)/.exec(start);
      const isCall = direct.test(start) || (variable && variables.has((variable[1] ?? variable[2]).toLowerCase()));
      if (!isCall) continue;
      const missing = ALERT_FLAGS.filter((flag) => !new RegExp(String.raw`(?:^|\s)${flag}(?:[\s=]|$)`).test(segment));
      calls.push({ line, missing });
    }
  }
  return calls;
}

/** One finding per call that lacks a flag. `files` are `{ rel, text }` of shell scripts. */
export function alertCallFindings(files) {
  const findings = [];
  for (const { rel, text } of files) {
    for (const { line, missing } of alertCalls(text)) {
      if (missing.length === 0) continue;
      findings.push(
        `${rel}:${line}: call of alert-mail.sh without ${missing.join(" and ")}: every call needs ${ALERT_FLAGS.join(", ")} or a staging failure is filed as a production level 1 alert (docs/FRAME.md 7b)`,
      );
    }
  }
  return findings;
}
