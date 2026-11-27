#!/bin/sh
# Print the nginx API upstream for the backend selected by the Compose profile.
#
# Docker's embedded DNS resolves service names for containers attached to the
# Compose network: `api` exists only under --profile django, `nest-api` only
# under --profile nest. An explicit API_UPSTREAM always wins.
set -eu

if [ -n "${API_UPSTREAM:-}" ]; then
  printf '%s\n' "$API_UPSTREAM"
  exit 0
fi

attempts="${NGINX_UPSTREAM_MAX_ATTEMPTS:-30}"
retry_seconds="${NGINX_UPSTREAM_RETRY_SECONDS:-1}"
attempt=0

while [ "$attempt" -lt "$attempts" ]; do
  if getent hosts api >/dev/null 2>&1; then
    printf '%s\n' 'api:8585'
    exit 0
  fi
  if getent hosts nest-api >/dev/null 2>&1; then
    printf '%s\n' 'nest-api:8585/api'
    exit 0
  fi
  attempt=$((attempt + 1))
  if [ "$attempt" -lt "$attempts" ]; then
    sleep "$retry_seconds"
  fi
done

# No backend profile is active (plain `docker compose up`). Keep the historic
# Django-shaped upstream so the rendering step still produces a valid config.
echo 'nginx-upstream: no backend found on the Compose network; defaulting to api:8585' >&2
printf '%s\n' 'api:8585'
