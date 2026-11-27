# Approved Django → Nest deviations

The NestJS backend mirrors the Django HTTP and worker contracts. The seven
differences below are intentional and approved. Any other response or behavior
difference is a parity bug.

`scripts/response-diff.sh` compares both stacks over HTTP and explicitly skips
these seven cases. It never starts or stops containers.

## 1. Media files are removed with a Camera

Django deletes a Camera's metadata but leaves its MP4/GIF files on the shared
volume. Nest also removes the Camera's MP4 and GIF files when the Camera is
deleted, so the filesystem is left clean.

**Excluded from the response diff:** while `camera-media-deletion` is in
`DEVIATION_EXCLUSIONS` (the default), the script does not call
`DELETE /api/cameras/{id}/`. Removing that exclusion makes the script compare
the DELETE response. Other camera metadata endpoints are always compared.

## 2. Range support is added on stream only

Django's `GET /api/recordings/{id}/stream/` ignores `Range`. Nest supports
`Range` on that endpoint so browsers can seek. No other endpoint gains Range
handling.

**Excluded from the response diff:** the script never sends a `Range` header.
It does not compare partial-content behavior.

## 3. Graceful process cleanup on worker shutdown

Nest workers terminate their ffmpeg recording and snapshot processes on
SIGTERM/SIGINT. Django workers rely on container teardown. This is an
operational improvement with no HTTP response difference.

**Excluded from the response diff:** the script does not stop, restart, or
signal workers.

## 4. New signing variable invalidates existing Sessions

Django signs JWTs with its `SECRET_KEY`, populated from `DJANGO_SECRET_KEY`.
Nest signs JWTs with `NEST_JWT_SECRET_KEY`. A Session cookie issued by one
stack is therefore invalid on the other until the user logs in again.

**Excluded from the response diff:** the script logs in to each stack
separately and normalizes `Set-Cookie`, `access_token`, and other token values.

## 5. Empty initial Mongo database

A fresh Nest deployment starts with an empty MongoDB database. A fresh Django
deployment starts with migrated PostgreSQL tables and may contain operator
fixtures. The script therefore does not assume either stack's database is
empty.

**Excluded from the response diff:** the script requires caller-provisioned
matching fixture IDs (`CAMERA_ID`, `RECORDING_ID`) and does not compare
empty-database responses.

## 6. Millisecond date precision

Nest serializes metadata timestamps with millisecond precision. Django may
emit microsecond precision. Field names and semantics are unchanged.

**Excluded from the response diff:** the script replaces timestamp values in
normalized bodies and volatile date headers with placeholders.

## 7. Partial error-body coverage

A subset of Nest error bodies matches Django exactly. Remaining error bodies
may differ in wording while keeping the same status code.

**Excluded from the response diff:** the script compares success paths and does
not assert error-body equality. Authentication failures are handled by logging
in separately, not by comparing error payloads.

## Adding a deviation

Only approved, documented differences may be added:

- Record the decision in the issue/ADR that introduces it and add it here as a
  new named entry with the exact Django behavior, the Nest behavior, and the
  response-diff exclusion.
- Update `scripts/response-diff.sh` so the new case is skipped by name before
  the comparison runs; never widen normalization to hide an unapproved change.
- Add a regression test that pins the approved Nest behavior.
- Keep this file limited to the approved set; replacing an entry removes the
  superseded deviation rather than creating an implicit eighth one.
