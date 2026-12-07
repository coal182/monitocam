#!/bin/sh
# Print the nginx API upstream for the Nest backend.
#
# Docker's embedded DNS resolves `nest-api` once the Nest containers are on the
# Compose network. An explicit API_UPSTREAM always wins.
set -eu

if [ -n "${API_UPSTREAM:-}" ]; then
  printf '%s\n' "$API_UPSTREAM"
  exit 0
fi

attempts="${NGINX_UPSTREAM_MAX_ATTEMPTS:-30}"
retry_seconds="${NGINX_UPSTREAM_RETRY_SECONDS:-1}"
attempt=0

while [ "$attempt" -lt "$attempts" ]; do
  if getent hosts nest-api >/dev/null 2>&1; then
    printf '%s\n' 'nest-api:8585/api'
    exit 0
  fi
  attempt=$((attempt + 1))
  if [ "$attempt" -lt "$attempts" ]; then
    sleep "$retry_seconds"
  fi
done

# No Nest container is up yet (e.g. plain `docker compose up`). Keep a valid
# Nest-shaped upstream so the template still renders; Docker DNS resolves it
# per request as soon as the API starts.
echo 'nginx-upstream: no Nest API found on the Compose network; defaulting to nest-api:8585/api' >&2
printf '%s\n' 'nest-api:8585/api'
