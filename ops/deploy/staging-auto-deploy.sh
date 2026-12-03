#!/bin/bash
# ---------------------------------------------------------------------------
# Poll-based auto-deploy for EXAMPLELAB STAGING (develop -> :__STAGING_PORT__)
# on the Beyondles Labs host. Cron runs this every 2 minutes; silent when idle.
# NO `git clean` (the untracked .env lives at the repo root). NO seed, ever.
#
# The alert client needs --check, --environment and --level on EVERY call
# (check:frame, docs/FRAME.md 7b): without them a staging failure is filed as a
# production level 1 alert. This is staging, so level 3.
#
# Install: copy to /opt/scripts/examplelab-staging-auto-deploy.sh, replace
# __STAGING_PORT__, chmod 750, add to /etc/cron.d/beyondles-autodeploy. The
# cron line runs it through the host's shared build lock (one image build on
# the host at a time), never directly.
# ---------------------------------------------------------------------------
set -u
# Set to 1 only when staging is proven to run the current origin/develop: after
# a complete, verified deploy, or on an idle tick whose success marker equals
# origin/develop (clears fetch or resolve alerts once the cause is gone). A busy
# lock or a missing repo exit 0 too, but prove nothing and must not resolve.
CURRENT=0

_beyondles_alert_on_exit() {
  local rc=$?
  local mailer="/opt/scripts/alert-mail.sh"
  local name; name="$(basename "$0" .sh)"
  [ -x "$mailer" ] || return 0
  if [ "$rc" -ne 0 ]; then
    {
      echo "The deployment was aborted (exit code $rc)."
      echo "Staging may be on the new commit, partly migrated, or on the old version; the next tick retries."
      echo
      echo "Last log lines from ${LOG:-(no log file configured)}:"
      if [ -n "${LOG:-}" ] && [ -r "${LOG:-}" ]; then tail -n 30 "$LOG"; fi
    } | "$mailer" --key "$name" --check "examplelab.deploy.staging" --environment staging --level 3 --min-interval 3600 "Auto-deploy aborted: $name" >/dev/null 2>&1
  elif [ "${CURRENT:-0}" = 1 ]; then
    "$mailer" --key "$name" --check "examplelab.deploy.staging" --environment staging --level 3 --resolve "Auto-deploy: $name" </dev/null >/dev/null 2>&1
  fi
  return 0
}
trap _beyondles_alert_on_exit EXIT
# ---------------------------------------------------------------------------
REPO="/opt/examplelab/staging"
BRANCH="develop"
PORT="__STAGING_PORT__"
LOG="/var/log/examplelab-staging-autodeploy.log"
LOCK="/tmp/examplelab-staging-autodeploy.lock"
# Commit of the last SUCCESSFUL deploy. HEAD is no proof: `git reset --hard`
# runs before build/migrate/health, so after a failed deploy HEAD already equals
# origin/develop. The marker makes the next tick retry until it succeeds.
MARK="/var/lib/beyondles-autodeploy/examplelab-staging-deployed"
mkdir -p "$(dirname "$MARK")" || exit 1

# Lab-owned settings (ops/deploy/deploy.conf, checked by block 22): one value
# of `key=value`, comments and blanks dropped. Read after the reset, so the
# list always belongs to the commit being deployed.
deploy_conf() {
  [ -r "$REPO/ops/deploy/deploy.conf" ] || return 0
  sed -n "s/^[[:space:]]*$1[[:space:]]*=//p" "$REPO/ops/deploy/deploy.conf" | tail -n 1 | tr -d '
' | sed 's/#.*$//; s/^[[:space:]]*//; s/[[:space:]]*$//'
}
# The services of deploy.conf in EXTRA_SERVICES; fails when a name is not a
# service of the compose files (a typo must never leave old code running).
read_extra_services() {
  EXTRA_SERVICES=()
  local known svc
  known=" $("${COMPOSE[@]}" config --services | tr '
' ' ') "
  for svc in $(deploy_conf services); do
    if [[ ! "$svc" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || [ "$svc" = app ] || [[ "$known" != *" $svc "* ]]; then
      echo "deploy.conf names '$svc', which is not an extra service of docker/docker-compose.yml"
      return 1
    fi
    EXTRA_SERVICES+=("$svc")
  done
}
# True when a host setting has a non-empty value: environment first, then the
# .env (CR, blanks and one pair of quotes dropped). Never prints the value.
setting_present() {
  local v
  if v="$(printenv "$1")" && [ -n "$v" ]; then return 0; fi
  [ -f "$REPO/.env" ] || return 1
  v="$(sed -n "s/^[[:space:]]*\(export[[:space:]]\+\)\?$1=//p" "$REPO/.env" | tail -n 1 | tr -d '\r' | sed 's/^[[:space:]]*//; s/[[:space:]]*#.*$//; s/[[:space:]]*$//')"
  local dq='^"(.*)"$' sq="^'(.*)'\$"
  if [[ $v =~ $dq || $v =~ $sq ]]; then v="${BASH_REMATCH[1]}"; fi
  [ -n "$v" ]
}
# Required Lab settings (deploy.conf `require=`): staging only logs a missing
# one and goes on; the production deploy stops on it.
log_required_settings() {
  local name
  for name in $(deploy_conf require | tr ',' ' '); do
    setting_present "$name" || echo "[require] $name is missing or empty in the .env (the production deploy stops on it)"
  done
  return 0
}
# Waits up to 90 s until a service's container reports healthy.
service_healthy() {
  local i health
  for i in $(seq 1 45); do
    health="$("${COMPOSE[@]}" ps "$1" --format '{{.Health}}' 2>/dev/null | head -n 1)"
    [ "$health" = "healthy" ] && return 0
    sleep 2
  done
  return 1
}

# A lock waits (with a time limit) and says when it gives up; it never skips a
# tick silently: a run that is still busy is a fact the log has to show.
exec 9>"$LOCK"
flock -w 100 9 || { echo "[$(date '+%F %T')] previous run still holds the lock, skipped" >>"$LOG"; exit 0; }

[ -d "$REPO/.git" ] || exit 0
cd "$REPO" || exit 1

# A single failed fetch is a GitHub blip, not an incident: stay silent until it
# fails 8 ticks in a row (deploy-fetch-guard.sh, 2026-09-29). Without the guard
# file every failure still aborts loudly, as before.
FETCH_GUARD=/opt/scripts/deploy-fetch-guard.sh
if ! git fetch --quiet origin "$BRANCH"; then
  echo "[$(date '+%F %T')] git fetch failed" >>"$LOG"
  if [ -r "$FETCH_GUARD" ]; then . "$FETCH_GUARD"; fetch_failed "$(basename "$0" .sh)"; fi
  exit 1
fi
if [ -r "$FETCH_GUARD" ]; then . "$FETCH_GUARD"; fetch_ok "$(basename "$0" .sh)"; fi
LOCAL="$(git rev-parse @ 2>/dev/null)"
REMOTE="$(git rev-parse "origin/$BRANCH" 2>/dev/null)"
[ -n "$REMOTE" ] || { echo "[$(date '+%F %T')] cannot resolve origin/$BRANCH" >>"$LOG"; exit 1; }
if [ -f "$MARK" ] && [ "$(cat "$MARK")" = "$REMOTE" ]; then CURRENT=1; exit 0; fi

{
  # Inside the block every failing step aborts the run (a failed build must
  # never be followed by an "up" of the old image and a "deploy OK").
  set -eo pipefail
  echo "===================================================================="
  echo "[$(date '+%F %T')] new commits on $BRANCH: $LOCAL -> $REMOTE"
  git reset --hard "origin/$BRANCH"

  COMPOSE=(docker compose --env-file "$REPO/.env" -f "$REPO/docker/docker-compose.yml" -f "$REPO/docker/compose.staging.yml")

  log_required_settings
  read_extra_services
  echo "[build] app toolchain ${EXTRA_SERVICES[*]}"
  "${COMPOSE[@]}" build app toolchain "${EXTRA_SERVICES[@]}"

  echo "[db up]"
  "${COMPOSE[@]}" up -d postgres
  for i in $(seq 1 30); do
    status="$("${COMPOSE[@]}" ps postgres --format '{{.Health}}' 2>/dev/null || echo '')"
    [ "$status" = "healthy" ] && break
    sleep 2
  done
  [ "$("${COMPOSE[@]}" ps postgres --format '{{.Health}}')" = "healthy" ] || { echo "postgres not healthy"; exit 1; }

  echo "[migrate]"
  "${COMPOSE[@]}" run --rm --no-deps toolchain npx prisma migrate deploy

  echo "[app up] app ${EXTRA_SERVICES[*]}"
  "${COMPOSE[@]}" up -d app "${EXTRA_SERVICES[@]}"

  echo "[health]"
  ok=0
  for i in $(seq 1 45); do
    curl -sf -o /dev/null "http://127.0.0.1:${PORT}/api/health" && { ok=1; break; }
    sleep 2
  done
  [ "$ok" = "1" ] || { echo "health check on :${PORT} failed"; exit 1; }
  # Access door (access model, 2026-09-03): /api/health must report access == ok,
  # i.e. NEXT_PUBLIC_PLATFORM_URL AND the platform door are set. Otherwise the
  # Lab runs but lets nobody in — a deploy must not call that a success.
  ACCESS_DOOR="$(curl -s --max-time 10 "http://127.0.0.1:${PORT}/api/health" | grep -oE '"access":"[a-z_]+"' | cut -d'"' -f4)" || ACCESS_DOOR=""
  if [ "${ACCESS_DOOR:-}" != "ok" ]; then
    echo "ACCESS DOOR NOT OK on :${PORT} (access='${ACCESS_DOOR:-empty}'): NEXT_PUBLIC_PLATFORM_URL, PLATFORM_API_URL or PLATFORM_API_KEY missing in the .env."
    exit 1
  fi
  echo "[access door] ok"
  # Every listed service runs the new image and is healthy, or the deploy fails.
  for svc in "${EXTRA_SERVICES[@]}"; do
    service_healthy "$svc" || { echo "SERVICE NOT HEALTHY: $svc (listed in ops/deploy/deploy.conf)"; exit 1; }
    echo "[service] $svc healthy"
  done
  echo "[$(date '+%F %T')] deploy OK: $(git rev-parse --short @)"
  echo "$REMOTE" > "$MARK"
  CURRENT=1
} >>"$LOG" 2>&1
