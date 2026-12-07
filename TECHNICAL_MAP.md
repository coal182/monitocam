# Technical Map — MonitoCam Backend

## Stack

| Layer | Technology |
|-------|-----------|
| Web Framework | **NestJS 11** (Express platform, global `/api` prefix) |
| Task Queue | **BullMQ** (Redis-backed): `recordings` concurrency 2, `media` and `maintenance` concurrency 1 |
| Broker / Cache | **Redis 7** (appendonly), DB `NEST_REDIS_DB` (default 1), status keys prefixed with `nest:` |
| Database | **MongoDB 4.4.18** by default (`MONGO_IMAGE` override), replica set `rs0` |
| Auth | **JWT** + HttpOnly cookie; signed with `NEST_JWT_SECRET_KEY` (HS256, 24h fixed TTL) |
| Video Processing | **ffmpeg** (spawned child processes) |
| Validation / Config | Custom env validation in `src/config/app-config.ts` |

---

## Directory Structure

```
nest-backend/
├── package.json
├── tsconfig.json
├── src/
│   ├── main.ts                 # Nest API bootstrap (listen 0.0.0.0:PORT)
│   ├── configure-app.ts        # cookie-parser + global /api prefix
│   ├── app.module.ts           # Root module
│   ├── config/                 # AppConfig, env validation, tokens/module
│   ├── auth/                   # Login/logout/me, SessionService, SessionGuard
│   ├── cameras/                # CRUD/actions, status/errors/snapshot, SSE controller
│   ├── recordings/             # List/stream/download/delete, GIF delivery, cleanup
│   ├── health/                 # Health controller/service (Mongo probe)
│   ├── maintenance/            # Daily cleanup processor + repeatable scheduler
│   ├── database/               # Mongoose models/schemas, repositories, timestamps
│   ├── state/                  # Redis status store + BullMQ queue integration
│   └── workers/                # recorder/media/scheduler entrypoints and runtime
└── test/                       # Jest/supertest specs + compose contract test
```

---

## Container Architecture

Plain `docker compose up -d` starts only Redis + nginx. `--profile nest` starts
the Nest application stack.

```
┌─────────────┐     ┌─────────────────┐
│   nginx     │────▶│   nest-api      │
│  :80        │     │  NestJS :8585   │
└─────────────┘     └────────┬────────┘
                             │
                 ┌───────────┼──────────────┐
                 │           │              │
           ┌─────▼─────┐ ┌───▼─────┐  ┌─────▼──────────┐
           │   mongo   │ │  redis  │  │ nest-recorder  │
           │ (rs0 DB)  │ │ status +│  │ nest-media     │
           └───────────┘ │ broker  │  │ nest-scheduler │
                         │ +pub/sub│  └────────────────┘
                         └─────────┘
```

### BullMQ Queues

| Queue | Worker role | Concurrency | Purpose |
|-------|-------------|-------------|---------|
| `recordings` | `nest-recorder` | 2 | `start-recording` / `stop-recording` jobs and ffmpeg lifecycle |
| `media` | `nest-media` | 1 | On-demand GIF generation (`generate-gif`) |
| `maintenance` | `nest-scheduler` | 1 | Daily cleanup (`cleanup`, repeatable every 86,400,000 ms, 30 days) |

Queue names use the configured prefix (`NEST_QUEUE_PREFIX`, default `nest`).
Camera and Recording IDs are generated from MongoDB counters. Redis status keys
are `nest:recording:{id}` in DB `NEST_REDIS_DB=1`, and the pub/sub channel is
`NEST_STATUS_CHANNEL=monitocam:status:nest`.

---

## Data Models

### Camera

| Field | Type | Description |
|-------|------|-------------|
| `id` | number | Numeric ID from Mongo counter |
| `name` | string | Descriptive name (trimmed, max 100) |
| `rtsp_url` | string | Camera RTSP URL (must start with `rtsp://`, max 500) |
| `enabled` | boolean | Whether active (default `true`) |
| `created_at` | string | Creation timestamp (ISO UTC) |

### Recording

| Field | Type | Description |
|-------|------|-------------|
| `id` | number | Numeric ID from Mongo counter |
| `camera` | number | Camera ID (owner) |
| `camera_name` | string \| null | Camera name snapshot for responses |
| `filename` | string | MP4 filename |
| `path` | string | Full disk path |
| `status` | `"running" \| "completed" \| "failed"` | Recording lifecycle state |
| `error_message` | string | Failure detail (last ffmpeg stderr tail when failed) |
| `start_time` | string \| null | Recording start (ISO UTC) |
| `end_time` | string \| null | Recording end (ISO UTC) |
| `duration` | number \| null | Duration in seconds |
| `size` | number \| null | Size in bytes |
| `has_gif` | boolean | Whether GIF exists |
| `created_at` | string | Creation timestamp (ISO UTC) |
| `timestamp` | string \| null | Derived local-offset presentation timestamp |

---

## Data Flow: Recording Lifecycle

```
POST /api/cameras/ (enabled=true)
        │
        ▼
  CameraService.create()
        │
        ▼
  enqueue start-recording { cameraId } ───▶ BullMQ (queue: recordings)
        │
        ▼
  RecordingProcessor.start()
        │
        ├── camera missing/disabled → return
        │
        ▼
  spawn ffmpeg:
    -rtsp_transport udp -i <rtsp_url>
    -c:v copy -an -f mp4
    -movflags +frag_keyframe+empty_moov+default_base_moof
    -t <FRAGMENT_DURATION>
        │
        ▼
  create Recording(status=running) + set Redis status + start snapshot daemon
        │
        ▼
  wait for ffmpeg (timeout: FRAGMENT_DURATION + 300s)
        │
        ├── exitCode == 0 and file exists
        │       ├── finalize recording (end_time, duration, size, completed)
        │       └── generate GIF synchronously in recorder worker
        │
        └── exitCode != 0
                └── save recording as failed (error_message = last 2000 chars stderr)
        │
        ▼
  chainNext()
        │
        ├── on failure: wait 30s
        ├── camera still enabled and not terminating → enqueue next start-recording
        └── otherwise stop
```

Stop flow: `POST /api/cameras/{id}/stop/` enqueues `stop-recording`; the worker
terminates the active ffmpeg process, stops the snapshot daemon, clears Redis
status, and finalizes the latest open recording row.

---

## Data Flow: SSE (Real-Time)

```
Frontend (EventSource + Session cookie) ─GET /api/cameras/events/─▶ Nginx
                                                                │
                                                        proxy_buffering off
                                                                │
                                                                ▼
                                                      CameraEventsController
                                                                │
                                                        subscribeStatus(...)
                                                                │
                                                Redis pub/sub "monitocam:status:nest"
                                                                ▲
                                                                │
                                                    setRecording(cameraId, bool)
                                                (RedisRecordingStatusStore)
```

On connect, the controller emits a snapshot array with `{id, is_recording}` for
all cameras, then forwards status events as `data: {"camera_id": <id>, "is_recording": <bool>}`.
A `: keepalive` comment is sent every 30 seconds.

---

## API Endpoints

| Endpoint | Method | Auth | Purpose |
|----------|--------|------|---------|
| `/health/` | GET | No | Health check (+ Mongo probe) |
| `/auth/login/` | POST | No | Login → JWT + `access_token` cookie |
| `/auth/logout/` | POST | No | Clear cookie |
| `/auth/me/` | GET | Yes | `{username}` |
| `/cameras/` | GET | Yes | List cameras (with derived status) |
| `/cameras/` | POST | Yes | Create camera |
| `/cameras/{id}/` | GET | Yes | Camera detail |
| `/cameras/{id}/` | PUT/PATCH | Yes | Replace/update camera |
| `/cameras/{id}/` | DELETE | Yes | Delete camera, recordings and files |
| `/cameras/{id}/start/` | POST | Yes | Enqueue recording start |
| `/cameras/{id}/stop/` | POST | Yes | Enqueue recording stop |
| `/cameras/{id}/status/` | GET | Yes | Individual status |
| `/cameras/{id}/errors/` | GET | Yes | Recent failed recordings |
| `/cameras/{id}/snapshot/` | GET | Yes | Latest snapshot JPEG |
| `/cameras/statuses/` | GET | Yes | All statuses |
| `/cameras/events/` | GET | Yes | SSE stream |
| `/recordings/` | GET | Yes | List (`?camera_id=` filter) |
| `/recordings/{id}/` | GET | Yes | Recording detail |
| `/recordings/{id}/` | DELETE | Yes | Delete recording + disk files |
| `/recordings/{id}/stream/` | GET | Yes | Stream MP4 (range support) |
| `/recordings/{id}/download/` | GET | Yes | Download MP4 |
| `/recordings/{id}/get_gif/` | GET | Yes | Get/generate GIF |
| `/recordings/gifs/list/` | GET | Yes | Paginated recordings with GIF |
| `/recordings/gifs/{id}/file/` | GET | Yes | Serve GIF file (or enqueue generation) |
| `/recordings/cleanup/{days}/` | DELETE | Yes | Bulk cleanup (0 = all) |

---

## Security

- **Auth:** No database users. Fixed credentials via `AUTH_USERNAME` / `AUTH_PASSWORD` env vars.
- **JWT:** Nest signs with `NEST_JWT_SECRET_KEY` (HS256). 24h fixed expiry, carried in HttpOnly cookie (`SameSite=Lax`, `Secure` controlled by `NEST_COOKIE_SECURE`).
- **Session guard:** `SessionGuard` protects routes by default; `@Public()` marks public routes (`/auth/login/`, `/auth/logout/`, `/health/`). Cookie takes precedence over Bearer token.
- **Nginx:** Reverse proxy is the public entrypoint; it selects the Nest API via Docker DNS at startup and re-resolves the backend IP per request (`API_UPSTREAM` optional override).

---

## Key Configuration

| Variable / Constant | Default | Where defined |
|---------------------|---------|---------------|
| `FRAGMENT_DURATION` | `1800` s (30 min) | env / `src/config/app-config.ts` |
| `GIF_TARGET_DURATION` | `30` s | env / `src/config/app-config.ts` |
| `GIF_FPS` | `24` | env / `src/config/app-config.ts` |
| `RECORDINGS_PATH` | `/var/lib/monitocam/recordings` | env / `src/config/app-config.ts` |
| `TIME_ZONE` | `Europe/Madrid` | env / `src/config/app-config.ts` |
| `NEST_JWT_SECRET_KEY` | `nest-local-only-change-me` outside production; required in production | env / `src/config/app-config.ts` |
| `NEST_REDIS_DB` | `1` | env / `src/config/app-config.ts` |
| `NEST_STATUS_CHANNEL` | `monitocam:status:nest` | env / `src/config/app-config.ts` |
| `NEST_QUEUE_PREFIX` | `nest` | env / `src/config/app-config.ts` |
| `MONGODB_URI` | `mongodb://mongo:27017/monitocam?replicaSet=rs0` | env / `src/config/app-config.ts` |
| `REDIS_URL` | `redis://localhost:6379/<NEST_REDIS_DB>` (or env value) | env / `src/config/app-config.ts` |
| `AUTH_USERNAME` / `AUTH_PASSWORD` | unset | env / `src/config/app-config.ts` |
| `NEST_COOKIE_SECURE` | `false` | env / `src/config/app-config.ts` |
| `JWT expiry` | 24h | `src/config/app-config.ts` (`sessionTtlSeconds`) |

---

## Design Decisions

1. **Redis as cross-container bridge** — API and workers run in separate containers. Recording status is shared via Redis keys (`nest:recording:{camera_id}`) + pub/sub for SSE.

2. **Continuous recording by chaining** — After a fragment ends, the recorder enqueues the next `start-recording` job. On failure it waits 30s before retrying.

3. **Synchronous GIF in recorder** — GIF is generated in the same recording worker after a successful fragment to avoid depending on media queue availability for the recording chain. On-demand GIFs still use the `media` queue.

4. **SSE over WebSockets** — Unidirectional, simpler than WebSockets. Redis pub/sub is used for broadcast.

5. **Progressive MP4 fragments** — `-movflags +frag_keyframe+empty_moov+default_base_moof` allows streaming MP4 before the file is fully written.

6. **Dynamic GIF speed** — `speed = max(1, floor(video_duration / gif_target_duration))`. The GIF covers the whole fragment as a timelapse. Timeout scales with video duration.

7. **Nginx selects the API upstream** — `scripts/nginx-upstream.sh` detects `nest-api` via Docker DNS at start and exports `API_UPSTREAM` (explicit override wins). Nginx re-resolves that host per request, so restarted API containers do not leave it pointing at an old IP. `/api/` is proxied to `nest-api:8585/api`.

8. **Tests without running Docker stack** — Jest/supertest suites cover config, auth, cameras, recordings, GIFs, cleanup, SSE, workers and persistence seams. Compose/nginx contract is checked with `node --test test/compose.test.js`.

9. **Stale status cleanup** — Recorder worker startup clears Nest-owned `nest:recording:{id}` keys to prevent false "recording" state after restarts.

10. **Bounded stop on delete** — Camera deletion waits up to 5s for the stop job via BullMQ `QueueEvents`; if the worker misses the deadline it logs a warning and still removes files/metadata.

---

## Testing

```bash
cd nest-backend && npm test
cd nest-backend && npm run test:compose
```

Representative suites in `nest-backend/test/`:

| File | What it covers |
|------|----------------|
| `config.e2e-spec.ts` | Env/config validation |
| `auth.e2e-spec.ts` | Login/logout/me and session behavior |
| `cameras.e2e-spec.ts` | Camera CRUD/actions/status/errors |
| `recordings.e2e-spec.ts` | Recording list/detail/stream/download/delete |
| `gif-endpoints.e2e-spec.ts` / `gif-service.spec.ts` | GIF delivery and generation |
| `cleanup.e2e-spec.ts` / `cleanup.service.spec.ts` | Cleanup endpoint/service |
| `sse.e2e-spec.ts` | SSE status stream |
| `recording-processor.spec.ts` / `media-processor.spec.ts` | Worker job processing |
| `recording-status-store.spec.ts` | Redis status/pub-sub behavior |
| `workers.spec.ts` | Worker runtime/bootstrap wiring |
| `persistence-initializer.spec.ts` / `mongo-repositories.e2e-spec.ts` | Persistence contracts |
| `compose.test.js` | Compose/nginx profile contract (`node --test`) |

The Nest suite runs 170 tests (10 MongoDB replica-set tests are opt-in via
`npm run test:repositories`).

---

## Key System Files

| File | Role |
|------|------|
| `nest-backend/src/config/app-config.ts` | Env validation and runtime config |
| `nest-backend/src/configure-app.ts` | Cookie parser + global `/api` prefix |
| `nest-backend/src/auth/session.service.ts` | JWT signing/verification (24h fixed TTL) |
| `nest-backend/src/auth/session.guard.ts` | Default auth guard (`@Public()` opt-out) |
| `nest-backend/src/cameras/camera.service.ts` | Camera CRUD/actions and status/error aggregation |
| `nest-backend/src/cameras/camera-events.controller.ts` | SSE stream backed by Redis pub/sub |
| `nest-backend/src/recordings/recordings.service.ts` | Recording access, stream/download/delete |
| `nest-backend/src/recordings/gif-delivery.service.ts` | On-demand GIF delivery/enqueue + GIF list |
| `nest-backend/src/workers/recording.processor.ts` | ffmpeg fragment chain and stop/finalize logic |
| `nest-backend/src/workers/gif.service.ts` | ffmpeg GIF generation |
| `nest-backend/src/workers/worker-runtime.ts` | Startup status reset and graceful worker shutdown |
| `nest-backend/src/state/redis-recording-status.store.ts` | Redis status keys and pub/sub channel |
| `nest-backend/src/state/bullmq-job-queues.ts` | BullMQ queue producer / repeatable jobs |
| `docker-compose.yml` | Nest/Redis/Mongo/nginx/prod services and profiles |
| `nginx.conf` | Reverse proxy, SPA fallback, SSE buffering settings |
| `scripts/nginx-upstream.sh` | Nest API upstream detection |