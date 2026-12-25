#!/bin/bash
# ---------------------------------------------------------------------------
# The three nightly jobs of the access lists (Dev #453), one after the other:
#   access-reconcile  computes again who sees a thing and repairs a difference
#   access-purge      erases what was in the trash or locked for 30 days
#   brain-follow      makes The Brain forget, and learn anew, what the click or
#                     the purge before it left to the night
# All run in the toolchain container through scripts/run-job.ts, which logs
# one line per job, records the heartbeat and reports to the reporting desk.
#
# Install on the host: copy to /opt/scripts/examplelab-access-nightly.sh,
# chmod 750, one line in /etc/cron.d/beyondles-jobs, e.g.
#   45 2 * * * root /opt/scripts/examplelab-access-nightly.sh /opt/examplelab/production
# The folder is the checkout with its .env, as for ops/deploy. On staging the
# second argument "staging" adds docker/compose.staging.yml.
# A failed job never keeps the next one from running; exit 1 if any of them did
# not complete.
# ---------------------------------------------------------------------------
set -euo pipefail

REPO="${1:?usage: access-nightly.sh <checkout with .env> [staging]}"
[ -f "$REPO/.env" ] || { echo "job=access-nightly-cron status=incomplete counts=none error=missing_settings"; exit 1; }

COMPOSE=(docker compose --env-file "$REPO/.env" -f "$REPO/docker/docker-compose.yml")
if [ "${2:-}" = "staging" ]; then COMPOSE+=(-f "$REPO/docker/compose.staging.yml"); fi

FAILED=0
for JOB in access-reconcile access-purge brain-follow; do
  if ! "${COMPOSE[@]}" run --rm --no-deps toolchain npm run --silent job -- "$JOB"; then FAILED=$((FAILED + 1)); fi
done

if [ "$FAILED" -gt 0 ]; then
  echo "job=access-nightly-cron status=incomplete counts=failed=$FAILED error=job_failed"
  exit 1
fi
echo "job=access-nightly-cron status=complete counts=jobs=3"
