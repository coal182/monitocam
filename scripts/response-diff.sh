#!/usr/bin/env bash
# Compare deterministic Django and Nest HTTP responses using curl only.
#
# This script never starts or stops containers. Point it at two already-running
# stacks, each with matching fixtures. Base URLs must end at the API root:
#   Django direct:   DJANGO_BASE_URL=http://localhost:8585
#   Nest direct:     NEST_BASE_URL=http://localhost:8585/api
#   Nest via nginx:  NEST_BASE_URL=http://localhost   (nginx strips /api)
#
# Configurable environment:
#   DJANGO_BASE_URL / NEST_BASE_URL          default http://localhost:8585[/api]
#   DJANGO_COOKIE / NEST_COOKIE               raw Cookie headers; skip jar login
#   DJANGO_COOKIE_JAR / NEST_COOKIE_JAR       cookie jar paths (created if absent)
#   AUTH_USERNAME / AUTH_PASSWORD             login credentials (default admin/admin)
#   CAMERA_ID / RECORDING_ID                  shared fixture ids (default 1)
#   DJANGO_CAMERA_ID / NEST_CAMERA_ID          per-stack id overrides
#   DJANGO_RECORDING_ID / NEST_RECORDING_ID    per-stack id overrides
#   CLEANUP_DAYS                              non-destructive cleanup days (default 9999)
#
# Normalization is limited to volatile ids, timestamps and tokens in bodies,
# plus the equivalent volatile headers. JSON is canonicalized (key order and
# whitespace) before that normalization so formatting differences are not
# mistaken for value differences. Error bodies are skipped on matching 4xx/5xx
# responses because partial error-body coverage is an approved deviation.
#
# Approved deviations explicitly excluded by name:
#   camera-media-deletion, stream-range, worker-shutdown-cleanup,
#   new-signing-variable, empty-initial-mongo, millisecond-dates,
#   partial-error-bodies
# See DEVIATIONS.md before adding another exclusion.

set -Eeuo pipefail

usage() {
  sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'
}

if [[ ${1:-} == "-h" || ${1:-} == "--help" ]]; then
  usage
  exit 0
fi

DJANGO_BASE_URL="${DJANGO_BASE_URL:-http://localhost:8585}"
NEST_BASE_URL="${NEST_BASE_URL:-http://localhost:8585/api}"
AUTH_USERNAME="${AUTH_USERNAME:-admin}"
AUTH_PASSWORD="${AUTH_PASSWORD:-admin}"
CAMERA_ID="${CAMERA_ID:-1}"
RECORDING_ID="${RECORDING_ID:-1}"
DJANGO_CAMERA_ID="${DJANGO_CAMERA_ID:-$CAMERA_ID}"
NEST_CAMERA_ID="${NEST_CAMERA_ID:-$CAMERA_ID}"
DJANGO_RECORDING_ID="${DJANGO_RECORDING_ID:-$RECORDING_ID}"
NEST_RECORDING_ID="${NEST_RECORDING_ID:-$RECORDING_ID}"
CLEANUP_DAYS="${CLEANUP_DAYS:-9999}"

readonly DEVIATION_EXCLUSIONS=(
  camera-media-deletion
  stream-range
  worker-shutdown-cleanup
  new-signing-variable
  empty-initial-mongo
  millisecond-dates
  partial-error-bodies
)

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/monitocam-response-diff.XXXXXX")"
DJANGO_COOKIE_JAR="${DJANGO_COOKIE_JAR:-$TMP_DIR/django.cookies}"
NEST_COOKIE_JAR="${NEST_COOKIE_JAR:-$TMP_DIR/nest.cookies}"
FAILURES=0

cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

die() {
  echo "ERROR: $*" >&2
  exit 1
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || die "missing required command: $1"
}

require_command curl
require_command diff
require_command python3

normalize_body() {
  python3 - "$1" <<'PY'
import json
import re
import sys

raw = open(sys.argv[1], encoding="utf-8", errors="replace").read()

ID_KEYS = {"id", "camera", "camera_id", "recording_id", "user_id"}
TIMESTAMP_KEYS = {"created_at", "updated_at", "start_time", "end_time", "timestamp", "date"}
TOKEN_KEYS = {"access_token", "refresh_token", "token", "session"}
TIMESTAMP_RE = re.compile(
    r"\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})\b"
)


def normalize(value, key=None):
    if isinstance(value, dict):
        return {k: normalize(v, k) for k, v in value.items()}
    if isinstance(value, list):
        return [normalize(item) for item in value]
    if key in ID_KEYS:
        return "<ID>"
    if key in TIMESTAMP_KEYS:
        return "<TIMESTAMP>"
    if key in TOKEN_KEYS:
        return "<TOKEN>"
    if isinstance(value, str):
        return TIMESTAMP_RE.sub("<TIMESTAMP>", value)
    return value


try:
    parsed = json.loads(raw)
except json.JSONDecodeError:
    text = TIMESTAMP_RE.sub("<TIMESTAMP>", raw)
    text = re.sub(r"/camera[s]?/\d+/", "/cameras/<ID>/", text)
    text = re.sub(r"/recordings/\d+/", "/recordings/<ID>/", text)
    text = re.sub(r"(?i)(session|access_token|refresh_token|token)=[^&\s]+", r"\1=<TOKEN>", text)
    sys.stdout.write(text)
else:
    # Canonical serialization only: values are untouched except the volatile
    # allowlists above.
    sys.stdout.write(json.dumps(normalize(parsed), sort_keys=True, separators=(",", ":")))
PY
}

normalize_headers() {
  LC_ALL=C sed -E \
    -e '/^(date|expires|last-modified|etag|server|x-request-id|x-powered-by|set-cookie|content-length):/Id' \
    -e 's#/cameras/[0-9]+/#/cameras/<ID>/#g' \
    -e 's#/camera_[0-9]+/#/camera_<ID>/#g' \
    -e 's#/recordings/[0-9]+/#/recordings/<ID>/#g' \
    -e 's#(Session|Bearer)[[:space:]][^[:space:]]+#\1 <TOKEN>#g' \
    "$1" | LC_ALL=C sort
}

login() {
  local stack="$1" base="$2" jar="$3" code
  code="$(curl -sS --max-time 30 -X POST \
    -c "$jar" \
    -o "$TMP_DIR/$stack-login.body" \
    -D "$TMP_DIR/$stack-login.headers" \
    -w '%{http_code}' \
    --data-urlencode "username=$AUTH_USERNAME" \
    --data-urlencode "password=$AUTH_PASSWORD" \
    "$base/auth/login/")"
  echo "$code" > "$TMP_DIR/$stack-login.status"
  if [[ "$code" != "200" ]]; then
    echo "Login failed for $stack ($code):" >&2
    cat "$TMP_DIR/$stack-login.body" >&2
    die "check $base and AUTH_USERNAME/AUTH_PASSWORD"
  fi
}

request() {
  local stack="$1" label="$2" method="$3" path="$4" base jar cookie code
  if [[ "$stack" == "django" ]]; then
    base="$DJANGO_BASE_URL"
    jar="$DJANGO_COOKIE_JAR"
    cookie="${DJANGO_COOKIE:-}"
  else
    base="$NEST_BASE_URL"
    jar="$NEST_COOKIE_JAR"
    cookie="${NEST_COOKIE:-}"
  fi

  local -a args=(-sS --max-time 30 -X "$method")
  if [[ -n "$cookie" ]]; then
    args+=(-H "Cookie: $cookie")
  else
    args+=(-b "$jar")
  fi

  code="$(curl "${args[@]}" \
    -o "$TMP_DIR/$stack-$label.body" \
    -D "$TMP_DIR/$stack-$label.headers" \
    -w '%{http_code}' \
    "$base$path")"
  echo "$code" > "$TMP_DIR/$stack-$label.status"
}

compare_part() {
  local label="$1" part="$2" left="$3" right="$4"
  if ! diff -u "$left" "$right" > "$TMP_DIR/$label-$part.diff"; then
    echo "DIFF [$label] $part:"
    sed 's/^/  /' "$TMP_DIR/$label-$part.diff"
    FAILURES=$((FAILURES + 1))
  fi
}

compare_response() {
  local label="$1"
  local django_status nest_status
  django_status="$(cat "$TMP_DIR/django-$label.status")"
  nest_status="$(cat "$TMP_DIR/nest-$label.status")"

  compare_part "$label" status \
    "$TMP_DIR/django-$label.status" "$TMP_DIR/nest-$label.status"

  normalize_headers "$TMP_DIR/django-$label.headers" > "$TMP_DIR/django-$label.norm-headers"
  normalize_headers "$TMP_DIR/nest-$label.headers" > "$TMP_DIR/nest-$label.norm-headers"
  compare_part "$label" headers \
    "$TMP_DIR/django-$label.norm-headers" "$TMP_DIR/nest-$label.norm-headers"

  if [[ "$django_status" == "$nest_status" && "$django_status" =~ ^[45][0-9][0-9]$ ]]; then
    echo "SKIP [$label] body: matching $django_status error (deviation partial-error-bodies)"
    return
  fi

  normalize_body "$TMP_DIR/django-$label.body" > "$TMP_DIR/django-$label.norm-body"
  normalize_body "$TMP_DIR/nest-$label.body" > "$TMP_DIR/nest-$label.norm-body"
  compare_part "$label" body \
    "$TMP_DIR/django-$label.norm-body" "$TMP_DIR/nest-$label.norm-body"
}

echo "Excluded approved deviations: ${DEVIATION_EXCLUSIONS[*]}"
echo "Django: $DJANGO_BASE_URL"
echo "Nest:   $NEST_BASE_URL"

login django "$DJANGO_BASE_URL" "$DJANGO_COOKIE_JAR"
login nest "$NEST_BASE_URL" "$NEST_COOKIE_JAR"
compare_response login

request django me GET /auth/me/
request nest me GET /auth/me/
compare_response me

request django camera-detail GET "/cameras/${DJANGO_CAMERA_ID}/"
request nest camera-detail GET "/cameras/${NEST_CAMERA_ID}/"
compare_response camera-detail

request django camera-status GET "/cameras/${DJANGO_CAMERA_ID}/status/"
request nest camera-status GET "/cameras/${NEST_CAMERA_ID}/status/"
compare_response camera-status

request django recording-list GET "/recordings/?camera_id=${DJANGO_CAMERA_ID}"
request nest recording-list GET "/recordings/?camera_id=${NEST_CAMERA_ID}"
compare_response recording-list

request django recording-detail GET "/recordings/${DJANGO_RECORDING_ID}/"
request nest recording-detail GET "/recordings/${NEST_RECORDING_ID}/"
compare_response recording-detail

request django gif-list GET "/recordings/gifs/list/"
request nest gif-list GET "/recordings/gifs/list/"
compare_response gif-list

request django cleanup DELETE "/recordings/cleanup/${CLEANUP_DAYS}/"
request nest cleanup DELETE "/recordings/cleanup/${CLEANUP_DAYS}/"
compare_response cleanup

request django health GET /health/
request nest health GET /health/
compare_response health

if (( FAILURES > 0 )); then
  echo "FAILED: $FAILURES unexpected difference(s)" >&2
  exit 1
fi

echo "OK: no unexpected differences"
