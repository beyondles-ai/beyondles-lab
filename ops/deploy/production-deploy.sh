#!/bin/bash
# ---------------------------------------------------------------------------
# Production deploy for EXAMPLELAB (main -> :__PROD_PORT__) on the Beyondles
# Labs host. The host's production watcher runs it when `main` moves, so a
# merge to `main` IS a production deploy. Run by that watcher or by an
# operator with the deploy role; never started by hand while a watcher exists.
# NO seed here, ever.
#
# Install: copy to /opt/scripts/examplelab-production-deploy.sh, replace
# __PROD_PORT__, chmod 750. The watcher's cron line goes through the host's
# shared build lock (one image build on the host at a time).
#
# Safety dumps (docs/RETENTION.md): every deploy dumps ALL tenants before the
# migration. Tenant/member deletion and retention only erase the live
# database, so the dumps are encrypted, private and age out. The deploy does
# not write them itself: it calls the shared script of the Labs host,
# /opt/scripts/pre-deploy-dump.sh (maintained centrally by Beyondles), the
# one place for every Lab:
#  - encrypted only (age, public recipient of the server backups; the server
#    cannot read its own dumps). No plaintext fallback: without encryption the
#    deploy stops before the migration.
#  - folder 700, file 600, pre-deploy-<stamp>.dump.age.
#  - a dump is deleted once older than PRE_DEPLOY_DUMP_MAX_DAYS (default 7),
#    checked at every deploy and by the daily server guard
#    (pre-deploy-dump.sh sweep, root cron), so none lives longer than that
#    plus one day; at most 5 are kept. This Lab needs no cron line for it.
# PRE_DEPLOY_DUMP_MAX_DAYS comes from the environment or, if unset there,
# from "$REPO/.env".
# ---------------------------------------------------------------------------
set -euo pipefail

REPO="/opt/examplelab/production"
BRANCH="main"
PORT="__PROD_PORT__"
LOG="/var/log/examplelab-production-deploy.log"
BACKUPS="/opt/examplelab/backups"
# Host setting: environment first, then the production .env, read the way
# `docker compose --env-file` reads it: CR (CRLF file), surrounding blanks,
# one pair of quotes and, when unquoted, a trailing " # comment" are dropped.
host_setting() {
  local v
  if v="$(printenv "$1")"; then printf '%s' "$v"; return 0; fi
  [ -f "$REPO/.env" ] || return 0
  local dq='^"(.*)"[[:space:]]*(#.*)?$' sq="^'(.*)'[[:space:]]*(#.*)?\$"
  v="$(sed -n "s/^[[:space:]]*\(export[[:space:]]\+\)\?$1=//p" "$REPO/.env" | tail -n 1 | tr -d '\r')"
  v="${v#"${v%%[![:space:]]*}"}"
  if [[ $v =~ $dq || $v =~ $sq ]]; then
    v="${BASH_REMATCH[1]}"
  else
    v="${v%%[[:space:]]#*}"
    v="${v%"${v##*[![:space:]]}"}"
  fi
  printf '%s' "$v"
}
PRE_DEPLOY_DUMP_MAX_DAYS="$(host_setting PRE_DEPLOY_DUMP_MAX_DAYS)"
DUMP_MAX_DAYS="${PRE_DEPLOY_DUMP_MAX_DAYS:-7}"
# Whole days, never 0 (and no leading zero: bash would read 08 as octal).
[[ "$DUMP_MAX_DAYS" =~ ^[1-9][0-9]*$ ]] || DUMP_MAX_DAYS=7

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
      say "deploy.conf names '$svc', which is not an extra service of docker/docker-compose.yml"
      return 1
    fi
    EXTRA_SERVICES+=("$svc")
  done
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

say() { echo "[$(date '+%F %T')] $*" | tee -a "$LOG"; }

# Age rule first, then keep at most the 5 newest. Minutes, not -mtime: find
# drops the fractional day there, so -mtime +7 only matches from 8 days on.
prune_dumps() {
  [ -d "$BACKUPS" ] || return 0
  local rc=0
  find "$BACKUPS" -maxdepth 1 -type f -name 'pre-deploy-*.dump*' -mmin +$((DUMP_MAX_DAYS * 1440)) -delete || rc=1
  local dumps=("$BACKUPS"/pre-deploy-*.dump*)
  if [ -e "${dumps[0]}" ]; then
    ls -t "${dumps[@]}" | tail -n +6 | xargs -r rm -- || rc=1
  fi
  return "$rc"
}

if [ "${1:-}" = "--prune-dumps" ]; then
  prune_dumps
  say "pre-deploy dumps pruned (max ${DUMP_MAX_DAYS} days, max 5)"
  exit 0
fi

cd "$REPO"
git fetch origin "$BRANCH"
LOCAL="$(git rev-parse @)"; REMOTE="$(git rev-parse origin/$BRANCH)"
say "deploy by $(whoami): $LOCAL -> $REMOTE"
git reset --hard "origin/$BRANCH"

COMPOSE=(docker compose --env-file "$REPO/.env" -f "$REPO/docker/docker-compose.yml")

# Loud mail door: a Lab that sends mail never goes live with the door off
# (every customer mail would fail). Checked before build and migration; the
# line names the settings only, never their values.
MAIL_DECLARED="$(deploy_conf mail)"
MAIL_HELD=""
if [ "$MAIL_DECLARED" != "no" ]; then
  MAIL_SWITCH="$(host_setting PLATFORM_MAIL_ENABLED | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
  # Unset or empty counts as on (the behaviour before the switch existed).
  case "$MAIL_SWITCH" in
    ""|true|1|yes|on) MAIL_STATE="on" ;;
    false|0|no|off|log) MAIL_STATE="off" ;;
    *) MAIL_STATE="invalid" ;;
  esac
  if [ "$MAIL_STATE" = "invalid" ]; then
    say "MAIL DOOR OFF: PLATFORM_MAIL_ENABLED in the .env has a value that is not understood (allowed: true or false, or leave it unset). Stopped before the migration."
    exit 1
  fi
  # Held back on purpose: the owner of this server decided that it sends no
  # mail for now. Only an explicit off or log together with
  # PLATFORM_MAIL_OFF_ON_PURPOSE=yes in the same .env counts; the deploy says
  # so in its log and then expects the running app to report the door off.
  MAIL_ON_PURPOSE="$(host_setting PLATFORM_MAIL_OFF_ON_PURPOSE | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
  if [ "$MAIL_STATE" = "off" ] && [ "$MAIL_ON_PURPOSE" = "yes" ]; then
    MAIL_HELD="yes"
    say "[mail door] OFF ON PURPOSE (PLATFORM_MAIL_OFF_ON_PURPOSE=yes): this server sends no mail."
  elif [ "$MAIL_STATE" != "on" ] || [ -z "$(host_setting PLATFORM_API_URL)" ] || [ -z "$(host_setting PLATFORM_API_KEY)" ]; then
    say "MAIL DOOR OFF: set PLATFORM_API_URL and PLATFORM_API_KEY in the .env and leave PLATFORM_MAIL_ENABLED unset or true, or declare mail=no in ops/deploy/deploy.conf. If this server holds mail back on purpose, set PLATFORM_MAIL_OFF_ON_PURPOSE=yes next to the switch. Stopped before the migration."
    exit 1
  fi
fi
# Required Lab settings (deploy.conf `require=NAME_ONE,NAME_TWO`): the Lab
# cannot run without them, so a missing or empty one stops the deploy before
# the dump and the migration. The line names the setting, never a value.
for REQUIRED in $(deploy_conf require | tr ',' ' '); do
  if [[ ! "$REQUIRED" =~ ^[A-Z_][A-Z0-9_]*$ ]]; then
    say "deploy.conf require= names '$REQUIRED', which is not a setting name (upper-case letters, digits, underscore). Stopped before the migration."
    exit 1
  fi
  if [ -z "$(host_setting "$REQUIRED")" ]; then
    say "REQUIRED SETTING MISSING: $REQUIRED is missing or empty in the .env (listed in require= of ops/deploy/deploy.conf). Stopped before the migration."
    exit 1
  fi
done
read_extra_services

say "[build] app toolchain ${EXTRA_SERVICES[*]}"
"${COMPOSE[@]}" build app toolchain "${EXTRA_SERVICES[@]}" 2>&1 | tee -a "$LOG" | tail -3

say "[db up]"
"${COMPOSE[@]}" up -d postgres >>"$LOG" 2>&1
for i in $(seq 1 30); do
  status="$("${COMPOSE[@]}" ps postgres --format '{{.Health}}' 2>/dev/null || echo '')"
  [ "$status" = "healthy" ] && break
  sleep 2
done
[ "$("${COMPOSE[@]}" ps postgres --format '{{.Health}}')" = "healthy" ] || { say "postgres not healthy"; exit 1; }

say "[safety dump before migrations]"
# Encrypted, private, age-limited: one shared script for every Lab.
# No plaintext fallback: without encryption the deploy stops here.
PRE_DEPLOY_DUMP_MAX_DAYS="$DUMP_MAX_DAYS" /opt/scripts/pre-deploy-dump.sh dump "$BACKUPS" -- \
  docker exec examplelab-production-postgres-1 pg_dump -U examplelab -d examplelab -Fc
# A dump that cannot be deleted must not stop the deploy; the daily server
# guard catches it.
prune_dumps || say "WARNING: could not prune every pre-deploy dump in $BACKUPS"

say "[migrate]"
"${COMPOSE[@]}" run --rm --no-deps toolchain npx prisma migrate deploy 2>&1 | tee -a "$LOG" | tail -3

say "[swap containers] app ${EXTRA_SERVICES[*]}"
"${COMPOSE[@]}" up -d app "${EXTRA_SERVICES[@]}" 2>&1 | tee -a "$LOG" | tail -2

say "[health]"
ok=0
for i in $(seq 1 45); do
  curl -sf -o /dev/null "http://127.0.0.1:${PORT}/api/health" && { ok=1; break; }
  sleep 2
done
[ "$ok" = "1" ] || { say "HEALTH CHECK FAILED on :${PORT}"; exit 1; }
# Access door (access model, 2026-09-03): /api/health must report access == ok,
# i.e. NEXT_PUBLIC_PLATFORM_URL AND the platform door are set.
ACCESS_DOOR="$(curl -s --max-time 10 "http://127.0.0.1:${PORT}/api/health" | grep -oE '"access":"[a-z_]+"' | cut -d'"' -f4)" || ACCESS_DOOR=""
if [ "${ACCESS_DOOR:-}" != "ok" ]; then
  say "ACCESS DOOR NOT OK on :${PORT} (access='${ACCESS_DOOR:-empty}'): NEXT_PUBLIC_PLATFORM_URL, PLATFORM_API_URL or PLATFORM_API_KEY missing in the .env."
  exit 1
fi
say "[access door] ok"
if [ "$MAIL_DECLARED" != "no" ]; then
  MAIL_DOOR="$(curl -s --max-time 10 "http://127.0.0.1:${PORT}/api/health" | grep -oE '"mail":"[a-z_]+"' | cut -d'"' -f4)" || MAIL_DOOR=""
  if [ "$MAIL_HELD" = "yes" ]; then
    [ "${MAIL_DOOR:-}" = "off" ] || { say "MAIL DOOR NOT OFF on :${PORT} although held back on purpose (mail='${MAIL_DOOR:-empty}')"; exit 1; }
    say "[mail door] off on purpose"
  else
    [ "${MAIL_DOOR:-}" = "on" ] || { say "MAIL DOOR NOT ON on :${PORT} (mail='${MAIL_DOOR:-empty}')"; exit 1; }
    say "[mail door] on"
  fi
fi
# Every listed service runs the new image and is healthy, or the deploy fails.
for svc in "${EXTRA_SERVICES[@]}"; do
  service_healthy "$svc" || { say "SERVICE NOT HEALTHY: $svc (listed in ops/deploy/deploy.conf)"; exit 1; }
  say "[service] $svc healthy"
done
say "deploy OK: $(git rev-parse --short @)"
