# NestJS backend

This directory holds the NestJS 11 backend that serves the whole application
under the `nest` Compose profile. There is no other backend. See the repository
root `.env.example` for all configuration variables and the root
[`README.md`](../README.md) for deployment.

## Configuration

- **Profiles:** plain `docker compose up -d` starts only Redis and nginx. Use
  `--profile nest` for the API + workers + Mongo, and `--profile prod` for
  certbot. nginx detects the Nest API at startup via Docker DNS and re-resolves
  its IP on every request, so a restarted Nest container does not require an
  nginx restart; `API_UPSTREAM` is only an optional override. Mongo restarts
  with the host (`unless-stopped`).
- **Environment:** Nest reads `NEST_JWT_SECRET_KEY`, `NEST_REDIS_DB`,
  `NEST_STATUS_CHANNEL`, `NEST_QUEUE_PREFIX`, `NEST_COOKIE_SECURE`,
  `MONGODB_URI`, `RECORDINGS_PATH`, `TIME_ZONE`, `FRAGMENT_DURATION`,
  `GIF_TARGET_DURATION` and `GIF_FPS` (24). Settings are validated in
  `src/config/app-config.ts`.
- **Queues:** `recordings` (recorder concurrency 2), `media` and `maintenance`
  (concurrency 1). Camera deletion waits up to 5s for the queued stop job via
  BullMQ `QueueEvents`; if the worker misses that deadline it logs a warning and
  still removes files/metadata, so an unresponsive recorder can leave a brief
  race rather than blocking the HTTP request indefinitely.
- **IDs and status isolation:** Camera and Recording IDs come from Mongo
  counters. Redis status keys use `nest:recording:{id}`, the pub/sub channel is
  `monitocam:status:nest`, and queues use the `nest` prefix. Status keys are
  cleared on recorder worker boot (`WorkerStartup`); only keys owned by this
  stack are removed and no other Redis database is touched.

## Workers

| Entrypoint | Compose service | Role |
|------------|-----------------|------|
| `dist/workers/recorder-main.js` | `nest-recorder` | ffmpeg recording + recording chain (BullMQ `recordings`) |
| `dist/workers/media-main.js` | `nest-media` | GIF generation (BullMQ `media`) |
| `dist/workers/scheduler-main.js` | `nest-scheduler` | Playback cleanup (BullMQ `maintenance`) |

Workers terminate their ffmpeg/snapshot child processes on SIGTERM/SIGINT.

## Manual verification checklist

Run this after a deploy that touches the recording chain. Use a real camera
configured in the UI or through the API.

1. [ ] Start the stack (nginx auto-detects the Nest API):

   ```bash
   docker compose --profile nest up -d
   docker compose --profile nest logs -f nest-recorder
   ```

2. [ ] Log in and create an enabled Camera:

   ```bash
   curl -sS -c /tmp/monitocam.cookies -X POST \
     -d 'username=admin&password=admin' http://localhost/api/auth/login/

   curl -sS -b /tmp/monitocam.cookies -H 'Content-Type: application/json' \
     -d '{"name":"Test camera","rtsp_url":"rtsp://<camera-ip>/stream","enabled":true}' \
     http://localhost/api/cameras/
   ```

   Note the returned numeric `id`. Adjust username/password if the env overrides
   differ.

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

7. [ ] Disable or delete the Camera and confirm
   `docker compose --profile nest logs nest-recorder` shows the stop job with no
   orphan ffmpeg process left behind.
