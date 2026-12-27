#!/bin/bash
# Runs the whole staging stack on this machine, as Portainer would, and checks what only a running stack
# shows. The `staging-stack` job of ci.yml runs it on every pull request; it is not run by Jenkins, whose
# host may be the one production is on. Needs Docker with Compose, git, curl and Node 20+, and about 4 GB
# of memory.
#
#   bash deploy/check-stack.sh
#
# Everything it starts has the project name cmplus-check, and is removed at the end with its volumes.
set -euo pipefail
cd "$(dirname "$0")/.."

random() { printf 'Aa1-%s' "$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"; }

export IMAGE_REGISTRY=ci.local/cmplus
IMAGE_TAG="sha-$(git rev-parse HEAD | cut -c1-12)"
export IMAGE_TAG
export STAGING_HOST=localhost PROXY_BIND=127.0.0.1 PROXY_PORT="${PROXY_PORT:-8850}"
export STACK_SUBNET="${STACK_SUBNET:-172.30.5.0/24}"
# A request from this machine reaches the stack from the gateway of its network: here that is the "HTTPS
# proxy", so this script can say who the client is.
export OUTER_PROXY_CIDR="${STACK_SUBNET%.*}.1/32"
export MSSQL_PID=Developer
MSSQL_SA_PASSWORD="$(random)" MSSQL_APP_PASSWORD="$(random)" JWT_SIGNING_KEY="$(random)$(random)" STAGING_SEED_PASSWORD="$(random)"
export MSSQL_SA_PASSWORD MSSQL_APP_PASSWORD JWT_SIGNING_KEY STAGING_SEED_PASSWORD

base="http://localhost:$PROXY_PORT"
compose() { docker compose -p cmplus-check -f infra/staging/docker-compose.yml "$@"; }
step() { printf '\n== %s\n' "$1"; }
fail() { echo "FAIL  $1" >&2; exit 1; }
finish() {
  status=$?
  if [ "$status" -ne 0 ]; then
    compose ps --all || true
    compose logs --no-color --tail 60 || true
  fi
  compose down --volumes --timeout 5 > /dev/null 2>&1 || true
  exit "$status"
}
trap finish EXIT

healthy() { HEALTH_URL="$base/health/ready" EXPECTED_VERSION="$IMAGE_TAG" HEALTH_TIMEOUT_SECONDS=180 node deploy/portainer.mjs wait-healthy; }
smoke() { SMOKE_BASE_URL="$base" SMOKE_EMAIL=pm@siam-construction.dev SMOKE_PASSWORD="$STAGING_SEED_PASSWORD" node deploy/smoke-test.mjs; }
# The status of a failed sign-in by the client $1, as the account $2.
sign_in_from() {
  curl --silent --output /dev/null --write-out '%{http_code}' --header "X-Forwarded-For: $1" --header 'X-Forwarded-Proto: https' \
    --header 'Content-Type: application/json' --data "{\"email\":\"$2@nobody.invalid\",\"password\":\"placeholder\"}" "$base/api/v1/auth/login"
}

step 'Build the images'
if [ "${SKIP_BUILD:-}" != true ]; then sh deploy/build-images.sh; fi

step 'First deployment: an empty database'
compose up --detach --quiet-pull
healthy
compose logs --no-color db-prepare | grep -F 'nothing to check or to back up' || fail 'db-prepare did not find an empty database'
seed="$(docker wait "$(compose ps --all --quiet seed)")"
[ "$seed" = 0 ] || fail "the seed ended with $seed"
smoke

step 'The api can write to its storage, as its own user'
compose exec -T api sh -c 'id -u && touch /var/cmplus/storage/check && rm /var/cmplus/storage/check'

step 'A wrong Host header is refused (F-4)'
code="$(curl --silent --output /dev/null --write-out '%{http_code}' --header 'Host: other.example.com' "$base/health/ready")"
[ "$code" = 400 ] || fail "another host was answered with $code"

step 'Each client has its own login limit, and cannot choose its address (F-1)'
for n in $(seq 1 10); do
  code="$(sign_in_from 203.0.113.7 "first-$n")"
  [ "$code" = 401 ] || fail "attempt $n of the first client was answered with $code"
done
code="$(sign_in_from 203.0.113.7 first-11)"; [ "$code" = 429 ] || fail "attempt 11 of the first client was answered with $code, not 429"
code="$(sign_in_from 203.0.113.8 second)"; [ "$code" = 401 ] || fail "another client was answered with $code: they share one limit"
# What a client writes itself stands left of what the outer proxy appends.
code="$(sign_in_from '198.51.100.1, 203.0.113.7' spoofed)"; [ "$code" = 429 ] || fail "a client that wrote its own X-Forwarded-For was answered with $code: the limit can be evaded"

step 'Second deployment: with data, so with a backup'
compose up --detach --force-recreate
healthy
compose exec -T mssql sh -c "ls -l /backup" | grep "_predeploy_.*_$IMAGE_TAG.bak" || fail 'there is no backup'
SMOKE_BASE_URL="$base" node deploy/smoke-test.mjs

step 'SQL Server stops when it is asked to, instead of being killed'
db="$(compose ps --quiet mssql)"
compose stop mssql
code="$(docker inspect --format '{{.State.ExitCode}}' "$db")"
[ "$code" = 0 ] || fail "it ended with $code (137 is killed)"

step 'The readiness check fails with the database, and never answers with the web app'
code="$(curl --silent --max-time 60 --output /dev/null --write-out '%{http_code}' "$base/health/ready")"
[ "$code" = 503 ] || fail "without a database it was answered with $code"

printf '\nThe staging stack works as %s.\n' "$IMAGE_TAG"
