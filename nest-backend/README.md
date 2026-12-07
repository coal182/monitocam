# NestJS backend

This directory holds the parallel NestJS 11 backend used by the `nest` Compose
profile. The Django backend remains available as a rollback under the
`django` profile. See the repository root `.env.example` for the profile toggle
and all configuration variables.

## Parity, configuration and deviations

- **Approved deviations:** see [`DEVIATIONS.md`](../DEVIATIONS.md). These are
  the only intentional differences from Django; anything else is a parity bug.
- **Response diff:** `scripts/response-diff.sh` compares deterministic HTTP
  responses from two running stacks and fails on unexpected differences. It
  never starts or stops containers. Run `scripts/response-diff.sh --help` for
  the base URLs, cookie jars and fixture ID overrides.
- **Profiles:** plain `docker compose up -d` starts only Redis and nginx.
  Use `--profile django` to roll back to the Django stack, `--profile nest` for
  this stack, `--profile harness` for the synthetic RTSP source, and
  `--profile prod` for certbot (as with Django). nginx detects the active
  backend at startup via Docker DNS and re-resolves its IP on every request, so
  a restarted Nest container does not require an nginx restart; `API_UPSTREAM`
  is only an optional override. Mongo restarts with the host (`unless-stopped`).
- **Environment:** Nest reads `NEST_JWT_SECRET_KEY`, `NEST_REDIS_DB`,
  `NEST_STATUS_CHANNEL`, `NEST_QUEUE_PREFIX`, `NEST_COOKIE_SECURE`,
  `MONGODB_URI`, `RECORDINGS_PATH`, `TIME_ZONE`, `FRAGMENT_DURATION`,
  `GIF_TARGET_DURATION` and `GIF_FPS` (24). Django uses `DJANGO_SECRET_KEY` for
  `SECRET_KEY` (insecure built-in default when unset); Compose's forwarded
  `JWT_SECRET_KEY` is legacy and unused by Django.
- **Queues:** `recordings` (recorder concurrency 2), `media` and `maintenance`
  (concurrency 1). Camera deletion waits up to 5s for the queued stop job via
  BullMQ `QueueEvents`; if the worker misses that deadline it logs a warning and
  still removes files/metadata, so an unresponsive recorder can leave a brief
  race rather than blocking the HTTP request indefinitely.
- **IDs and status isolation:** Camera and Recording IDs come from Mongo
  counters. Redis status keys use `nest:recording:{id}`, the pub/sub channel is
  `monitocam:status:nest`, and queues use the `nest` prefix so they never mix
  with Django's `recording:{id}` / `cameras:status` state.
- **Rollback:** `docker compose --profile nest down` followed by
  `docker compose --profile django up -d` (nginx detects the new backend). The
  Django suite stays runnable with `cd backend && python -m pytest tests/ -q`.

## RTSP harness (manual verification only)

The `harness` profile adds two public-image services:

| Service | Image | Role |
|---------|-------|------|
| `harness-rtsp` | `bluenviron/mediamtx:latest` | RTSP server on the internal Compose network, path `/test` |
| `harness-publisher` | `linuxserver/ffmpeg:latest` | Continuously publishes `testsrc2` + a sine tone to that path |

Both services carry **only** the `harness` profile. They never start with a
plain `docker compose up`, with `--profile django`, or with `--profile nest`
alone. The stream URL to use for a Camera is:

```text
rtsp://harness-rtsp:8554/test
```

It is also available as `HARNESS_RTSP_URL` in the root `.env.example`. Enter
this URL in the UI or API as-is: the hostname resolves on the Compose network
where the Nest worker runs, not on the host.

### Manual verification checklist

These steps are intentionally manual. There is no automated pipeline test for
the harness; `npm run test:compose` only checks the profile contract.

1. [ ] Start Nest with the harness (nginx auto-detects the Nest backend):

   ```bash
   docker compose --profile nest --profile harness up -d
   docker compose --profile nest --profile harness logs -f harness-publisher
   ```

   Wait until ffmpeg reports it is streaming to `rtsp://harness-rtsp:8554/test`
   (Ctrl-C leaves the stack running).

2. [ ] Log in and create an enabled Camera using the harness URL:

   ```bash
   curl -sS -c /tmp/monitocam.cookies -X POST \
     -d 'username=admin&password=admin' http://localhost/api/auth/login/

   curl -sS -b /tmp/monitocam.cookies -H 'Content-Type: application/json' \
     -d '{"name":"Harness camera","rtsp_url":"rtsp://harness-rtsp:8554/test","enabled":true}' \
     http://localhost/api/cameras/
   ```

   Note the returned numeric `id`. Alternatively use the Angular UI with the
   same URL and enable the Camera there. Adjust username/password if the env
   overrides differ.

3. [ ] Confirm the Camera reports `recording` (UI badge, or
   `GET /api/cameras/{id}/status/` with the cookie jar).

4. [ ] Observe **consecutive Fragments**. The default `FRAGMENT_DURATION` is
   1800s, so a completed Fragment appears roughly 30 minutes after recording
   starts and the next one is chained automatically. Check that
   `/mnt/usb/monitocam/camera_{id}/` gains another `*.mp4` with a later
   timestamp after the second rollover. `GET /api/recordings/?camera_id={id}`
   should list both.

5. [ ] Observe **inline GIFs**. Each completed Fragment must have a sibling
   `.gif` with the same basename, written by the recording worker without a
   separate on-demand request. `GET /api/recordings/{recording_id}/get_gif/`
   must serve that GIF (via the nginx internal redirect).

6. [ ] Observe a **refreshed snapshot** while recording. Repeat with a fresh
   cache-buster each time:

   ```bash
   curl -sS -b /tmp/monitocam.cookies \
     'http://localhost/api/cameras/{id}/snapshot/?t=1' -o /tmp/snap-1.jpg
   curl -sS -b /tmp/monitocam.cookies \
     'http://localhost/api/cameras/{id}/snapshot/?t=2' -o /tmp/snap-2.jpg
   ```

   Both calls must return `200` with `Content-Type: image/jpeg`, and the JPEGs
   must change (compare `sha256sum`, file sizes, or the `mtime` of
   `/mnt/usb/monitocam/camera_{id}/snapshot.jpg`) because the daemon rewrites
   the snapshot about every two seconds.

7. [ ] Disable or delete the Camera, then stop the same stack with
   `docker compose --profile nest --profile harness down`. Confirm no
   `harness-*` services appear in `docker compose config --services` unless
   the `harness` profile is explicitly supplied.
