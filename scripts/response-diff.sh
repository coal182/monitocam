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
# Compared endpoints: login, me, logout, 401 bodies, camera list/detail/status,
# statuses, errors, snapshot, start/stop, recording list/detail/stream/download,
# get_gif, gifs list/file, cleanup and health. Binary payloads (image/video) are
# compared on status and headers only; their bytes are not deterministic across
# independent stacks.
#
# Normalization is limited to volatile ids, timestamps and tokens in bodies,
# plus the equivalent volatile headers. JSON is canonicalized (key order and
# whitespace) before that normalization so formatting differences are not
# mistaken for value differences. Timestamp and token normalization are enabled
# only by their matching deviation below.
#
# Approved deviations explicitly gated by DEVIATION_EXCLUSIONS:
#   camera-media-deletion, stream-range, worker-shutdown-cleanup,
#   new-signing-variable, empty-initial-mongo, millisecond-dates,
#   partial-error-bodies
# See DEVIATIONS.md before changing this list or adding an exclusion.
# --- end help ---

set -Eeuo pipefail

usage() {
  sed -n '2,/^# --- end help ---$/p' "$0" | sed 's/^# \{0,1\}//' | sed '$d'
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

excluded() {
  local candidate="$1" name
  for name in "${DEVIATION_EXCLUSIONS[@]}"; do
    if [[ "$name" == "$candidate" ]]; then
      return 0
    fi
  done
  return 1
}

# Volatile values are only hidden when their approved deviation is active.
export DIFF_NORMALIZE_TIMESTAMPS=0 DIFF_NORMALIZE_TOKENS=0
if excluded millisecond-dates; then DIFF_NORMALIZE_TIMESTAMPS=1; fi
if excluded new-signing-variable; then DIFF_NORMALIZE_TOKENS=1; fi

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
import os
import re
import sys

raw = open(sys.argv[1], encoding="utf-8", errors="replace").read()
normalize_timestamps = os.environ["DIFF_NORMALIZE_TIMESTAMPS"] == "1"
normalize_tokens = os.environ["DIFF_NORMALIZE_TOKENS"] == "1"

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
    if normalize_timestamps and key in TIMESTAMP_KEYS:
        return "<TIMESTAMP>"
    if normalize_tokens and key in TOKEN_KEYS:
        return "<TOKEN>"
    if isinstance(value, str):
        if normalize_timestamps:
            value = TIMESTAMP_RE.sub("<TIMESTAMP>", value)
        if normalize_tokens:
            value = re.sub(r"(?i)(session|access_token|refresh_token|token)=[^&\s]+", r"\1=<TOKEN>", value)
    return value


try:
    parsed = json.loads(raw)
except json.JSONDecodeError:
    text = raw
    if normalize_timestamps:
        text = TIMESTAMP_RE.sub("<TIMESTAMP>", text)
    text = re.sub(r"/camera[s]?/\d+/", "/cameras/<ID>/", text)
    text = re.sub(r"/recordings/\d+/", "/recordings/<ID>/", text)
    if normalize_tokens:
        text = re.sub(r"(?i)(session|access_token|refresh_token|token)=[^&\s]+", r"\1=<TOKEN>", text)
    sys.stdout.write(text)
else:
    sys.stdout.write(json.dumps(normalize(parsed), sort_keys=True, separators=(",", ":")))
PY
}

normalize_headers() {
  LC_ALL=C sed -E \
    -e '/^(date|expires|last-modified|etag|server|x-request-id|x-powered-by|set-cookie|content-length):/Id' \
    -e 's#/cameras/[0-9]+/#/cameras/<ID>/#g' \
    -e 's#/camera_[0-9]+/#/camera_<ID>/#g' \
    -e 's#/recordings/[0-9]+/#/recordings/<ID>/#g' \
    -e 's#^[Cc]ontent-[Dd]isposition:.*#Content-Disposition: <FILE>#' \
    -e 's#^[Xx]-[Aa]ccel-[Rr]edirect:.*#X-Accel-Redirect: <PATH>#' \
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
  local auth="${5:-cookie}" extra_header="${6:-}"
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
  if [[ "$auth" == "cookie" ]]; then
    if [[ -n "$cookie" ]]; then
      args+=(-H "Cookie: $cookie")
    else
      args+=(-b "$jar")
    fi
  fi
  if [[ -n "$extra_header" ]]; then
    args+=(-H "$extra_header")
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

skip_body() {
  echo "SKIP [$1] body: $2"
}

compare_response() {
  local label="$1" mode="${2:-standard}"
  local django_status nest_status
  django_status="$(cat "$TMP_DIR/django-$label.status")"
  nest_status="$(cat "$TMP_DIR/nest-$label.status")"

  compare_part "$label" status \
    "$TMP_DIR/django-$label.status" "$TMP_DIR/nest-$label.status"

  normalize_headers "$TMP_DIR/django-$label.headers" > "$TMP_DIR/django-$label.norm-headers"
  normalize_headers "$TMP_DIR/nest-$label.headers" > "$TMP_DIR/nest-$label.norm-headers"
  compare_part "$label" headers \
    "$TMP_DIR/django-$label.norm-headers" "$TMP_DIR/nest-$label.norm-headers"

  if LC_ALL=C grep -qiE '^content-type: (image|video)/' "$TMP_DIR/django-$label.headers"; then
    skip_body "$label" 'binary payload (status and headers compared)'
    return
  fi

  if [[ "$mode" == "unauthorized" ]]; then
    # The 401 body is known to match on both stacks, so deviation 7 does not
    # hide it. Other error bodies stay gated by partial-error-bodies.
    :
  elif [[ "$django_status" == "$nest_status" && "$django_status" =~ ^[45][0-9][0-9]$ ]] && excluded partial-error-bodies; then
    skip_body "$label" "matching $django_status error (deviation partial-error-bodies)"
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

request django unauthorized-401 GET /cameras/ noauth
request nest unauthorized-401 GET /cameras/ noauth
compare_response unauthorized-401 unauthorized

request django cameras-list GET /cameras/
request nest cameras-list GET /cameras/
compare_response cameras-list

request django camera-detail GET "/cameras/${DJANGO_CAMERA_ID}/"
request nest camera-detail GET "/cameras/${NEST_CAMERA_ID}/"
compare_response camera-detail

request django camera-status GET "/cameras/${DJANGO_CAMERA_ID}/status/"
request nest camera-status GET "/cameras/${NEST_CAMERA_ID}/status/"
compare_response camera-status

request django cameras-statuses GET /cameras/statuses/
request nest cameras-statuses GET /cameras/statuses/
compare_response cameras-statuses

request django camera-errors GET "/cameras/${DJANGO_CAMERA_ID}/errors/"
request nest camera-errors GET "/cameras/${NEST_CAMERA_ID}/errors/"
compare_response camera-errors

request django camera-snapshot GET "/cameras/${DJANGO_CAMERA_ID}/snapshot/"
request nest camera-snapshot GET "/cameras/${NEST_CAMERA_ID}/snapshot/"
compare_response camera-snapshot

request django recording-list GET "/recordings/?camera_id=${DJANGO_CAMERA_ID}"
request nest recording-list GET "/recordings/?camera_id=${NEST_CAMERA_ID}"
compare_response recording-list

request django recording-detail GET "/recordings/${DJANGO_RECORDING_ID}/"
request nest recording-detail GET "/recordings/${NEST_RECORDING_ID}/"
compare_response recording-detail

request django recording-stream GET "/recordings/${DJANGO_RECORDING_ID}/stream/"
request nest recording-stream GET "/recordings/${NEST_RECORDING_ID}/stream/"
compare_response recording-stream

if excluded stream-range; then
  echo "SKIP stream-range: deviation stream-range excludes Range requests"
else
  request django stream-range GET "/recordings/${DJANGO_RECORDING_ID}/stream/" cookie 'Range: bytes=0-15'
  request nest stream-range GET "/recordings/${NEST_RECORDING_ID}/stream/" cookie 'Range: bytes=0-15'
  compare_response stream-range
fi

request django recording-download GET "/recordings/${DJANGO_RECORDING_ID}/download/"
request nest recording-download GET "/recordings/${NEST_RECORDING_ID}/download/"
compare_response recording-download

request django recording-get-gif GET "/recordings/${DJANGO_RECORDING_ID}/get_gif/"
request nest recording-get-gif GET "/recordings/${NEST_RECORDING_ID}/get_gif/"
compare_response recording-get-gif

request django gif-file GET "/recordings/gifs/${DJANGO_RECORDING_ID}/file/"
request nest gif-file GET "/recordings/gifs/${NEST_RECORDING_ID}/file/"
compare_response gif-file

request django gif-list GET "/recordings/gifs/list/"
request nest gif-list GET "/recordings/gifs/list/"
compare_response gif-list

request django camera-start POST "/cameras/${DJANGO_CAMERA_ID}/start/"
request nest camera-start POST "/cameras/${NEST_CAMERA_ID}/start/"
compare_response camera-start

request django camera-stop POST "/cameras/${DJANGO_CAMERA_ID}/stop/"
request nest camera-stop POST "/cameras/${NEST_CAMERA_ID}/stop/"
compare_response camera-stop

request django cleanup DELETE "/recordings/cleanup/${CLEANUP_DAYS}/"
request nest cleanup DELETE "/recordings/cleanup/${CLEANUP_DAYS}/"
compare_response cleanup

request django health GET /health/
request nest health GET /health/
compare_response health

if excluded camera-media-deletion; then
  echo "SKIP camera-delete: deviation camera-media-deletion excludes DELETE /cameras/{id}/"
else
  request django camera-delete DELETE "/cameras/${DJANGO_CAMERA_ID}/"
  request nest camera-delete DELETE "/cameras/${NEST_CAMERA_ID}/"
  compare_response camera-delete
fi

# Logout is last: it clears the session cookie in a real client.
request django logout POST /auth/logout/
request nest logout POST /auth/logout/
compare_response logout

if (( FAILURES > 0 )); then
  echo "FAILED: $FAILURES unexpected difference(s)" >&2
  exit 1
fi

echo "OK: no unexpected differences"
