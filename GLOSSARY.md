# MonitoCam — Context

IP camera video surveillance system with continuous recording and animated GIF previews.

## Stack

- **Backend:** NestJS 11 + BullMQ + MongoDB + Redis (`nest` profile)
- **Frontend:** Angular 21 (TypeScript)
- **Infra:** Docker Compose profiles (`nest`, `prod`) + Nginx reverse proxy
- **Auth:** JWT via HttpOnly cookie, hardcoded credentials from env vars (no database users). Nest signs with `NEST_JWT_SECRET_KEY`.
- **Storage:** ffmpeg subprocesses for recording, Redis cache for recording status, SSE for real-time updates

## Domain Glossary

| Term | Definition |
|------|------------|
| **Camera** | An IP camera identified by name and RTSP URL. Has `enabled` flag. Stored in MongoDB, with numeric IDs generated from a Mongo counter. |
| **Recording** | A video fragment captured from a Camera. One Recording belongs to exactly one Camera. Stored as `.mp4` files on disk, tracked in MongoDB. |
| **Fragment** | A single `.mp4` file produced by one ffmpeg session. Duration is configurable (`FRAGMENT_DURATION`, default 1800s = 30 minutes). |
| **GIF** | An animated timelapse thumbnail generated from a Recording's MP4. Duration is configurable (`GIF_TARGET_DURATION`, default 30s). Speed is auto-calculated as `video_duration / gif_target_duration`. Stored alongside the MP4 with same name but `.gif` extension. |
| **RecordingProcessor** | Nest worker component that runs the recording chain in the `nest-recorder` process. It spawns ffmpeg subprocesses through a process registry and tracks active processes in memory per worker. |
| **Recording Status** | Redis key indicating whether a camera is recording. Nest uses `nest:recording:{camera_id}` in Redis DB `NEST_REDIS_DB` and publishes changes on channel `NEST_STATUS_CHANNEL` (`monitocam:status:nest`). Shared between API and worker containers via Redis. |
| **Session** | The server-side fact that a valid, non-expired JWT exists in the `access_token` cookie. Only the server can verify it — the client cannot read the HttpOnly cookie. This is the sole source of truth for authentication. _Avoid_: login, token, "authenticated" (when meaning the client's belief). |
| **Fragment Duration** | Length of each video fragment in seconds. Default: 1800 (30 minutes). Configured via env/config. |
| **NAS** | Network Attached Storage. Production recordings are stored at `/mnt/usb/monitocam` on the host, mounted into containers at `/var/lib/monitocam/recordings`. |
| **SSE** | Server-Sent Events. Unidirectional real-time status updates from server to frontend via `EventSource`. Uses Redis pub/sub to broadcast recording status changes. |
| **Continuous Recording** | After a fragment finishes, the next one starts automatically by enqueuing the next recording job. No gap between fragments. |

## Architecture

```
┌─────────────┐     ┌─────────────┐
│   nginx     │────▶│  nest-api   │
│  :80        │     │  (NestJS)   │
└─────────────┘     └──────┬──────┘
                            │
               ┌────────────┼────────────┐
               │            │            │
         ┌─────▼─────┐ ┌────▼────┐ ┌────▼──────────┐
         │   mongo   │ │  redis  │ │ nest-recorder │
         │   (DB)    │ │(status+ │ │ nest-media    │
         └───────────┘ │ broker  │ │ nest-scheduler│
                       │ +pub/sub)│ └───────────────┘
                       └─────────┘
```

### Services (docker-compose.yml)

Plain `docker compose up -d` starts only Redis + nginx; use `--profile nest` for
the full application stack.

| Service | Profile | Role | Key Details |
|---------|---------|------|-------------|
| `redis` | none | Cache + broker + pub/sub | Redis 7, appendonly persistence |
| `nginx` | none | Reverse proxy + SPA | Detects `nest-api` via Docker DNS at start and re-resolves the backend IP per request (`API_UPSTREAM` optional override); strips `/api/`, `proxy_buffering off` for SSE |
| `mongo` | `nest` | Database | MongoDB 4.4.18 by default (`MONGO_IMAGE` override), replica set `rs0`, no host port published; restarts with the host |
| `mongo-init` | `nest` | Replica-set init | Initializes `rs0` and exits |
| `nest-api` | `nest` | NestJS app | Port 8585, global `/api` prefix |
| `nest-recorder` | `nest` | Recording worker | BullMQ `recordings`, concurrency 2, runs ffmpeg and snapshots |
| `nest-media` | `nest` | GIF worker | BullMQ `media`, concurrency 1 |
| `nest-scheduler` | `nest` | Maintenance scheduler/worker | BullMQ `maintenance`, concurrency 1, daily cleanup |
| `certbot` | `prod` | TLS certificates | Certbot helper for production SSL |

### Data Flow: Recording Lifecycle (Continuous Chain)

1. User creates Camera via UI → `POST /api/cameras/`
2. If `enabled=true`, the API enqueues a `start-recording` job
3. `nest-recorder` loads and validates the camera, then spawns an ffmpeg subprocess for one fragment
4. The recording row is created with `status=running`; Redis status is set to recording and a snapshot daemon is started
5. The worker waits until ffmpeg finishes (timeout: `FRAGMENT_DURATION + 300s`)
6. On success: the recording is finalized (`end_time`, `duration`, `size`, `status=completed`), then a GIF is generated synchronously in the same worker
7. On failure (`exitCode != 0`): the recording is saved as `failed` with `error_message` containing the last 2000 characters of ffmpeg stderr, then the worker waits 30s before the next attempt
8. If the camera is still enabled and the worker is not shutting down, the next fragment is chained by enqueuing another `start-recording` job
9. Recording status is set/cleared via Redis (`nest:recording:{id}`) and published to `monitocam:status:nest`

### Data Flow: GIF Generation

1. On-demand: User views a recording GIF → `GET /api/recordings/{id}/get_gif/` or `GET /api/recordings/gifs/{id}/file/`
2. If the sibling `.gif` does not exist, a `generate-gif` job is enqueued on the `media` queue and the API returns `{ "status": "generating", "message": "GIF generation started" }`
3. In the recording chain: the GIF is generated synchronously after ffmpeg finishes (not queued to `media`)
4. `NodeGifService` runs ffmpeg with palette generation
5. Speed auto-calculated: `speed = max(1, floor(video_duration / gif_target_duration))`
6. GIF saved alongside MP4 (same name, `.gif` extension)
7. `Recording.has_gif` is set to `true`

### Data Flow: SSE Real-Time Status

1. Frontend connects to `GET /api/cameras/events/` via `EventSource`
2. Nginx proxies to `nest-api` with `proxy_buffering off`
3. `CameraEventsController` streams Redis pub/sub channel `monitocam:status:nest`. The route requires a Session.
4. On connect, the API sends a snapshot with every camera and its current `is_recording` value
5. On recording start/stop: `RedisRecordingStatusStore` publishes a status change to Redis pub/sub
6. `SseService` in the frontend receives events, updates the `statuses` signal
7. `CamerasComponent` reads `statuses()` for real-time recording indicators

## Key Configuration

| Setting | Value | Location |
|---------|-------|----------|
| `FRAGMENT_DURATION` | `1800` (30 min) | `nest-backend/src/config/app-config.ts` / env |
| `GIF_TARGET_DURATION` | `30` (seconds) | `nest-backend/src/config/app-config.ts` / env |
| `GIF_FPS` | `24` | `nest-backend/src/config/app-config.ts` / env |
| `RECORDINGS_PATH` | `/var/lib/monitocam/recordings` | `nest-backend/src/config/app-config.ts` / env |
| `TIME_ZONE` | `Europe/Madrid` (configurable via env var) | `nest-backend/src/config/app-config.ts` / env |
| `JWT expiry` | 24 hours | `nest-backend/src/config/app-config.ts` (`sessionTtlSeconds`) |
| `NEST_JWT_SECRET_KEY` | Nest JWT signing key | `nest-backend/src/config/app-config.ts` / env |
| `NEST_REDIS_DB` | `1` | `nest-backend/src/config/app-config.ts` / env |
| `NEST_STATUS_CHANNEL` | `monitocam:status:nest` | `nest-backend/src/config/app-config.ts` / env |
| `NEST_QUEUE_PREFIX` | `nest` | `nest-backend/src/config/app-config.ts` / env |
| `AUTH_USERNAME` | env var | `docker-compose.yml` / env |
| `AUTH_PASSWORD` | env var | `docker-compose.yml` / env |

## API Endpoints

| Endpoint | Method | Auth | Description |
|----------|--------|------|-------------|
| `/auth/login/` | POST | No | Login, returns JWT + sets HttpOnly cookie |
| `/auth/logout/` | POST | No | Clears cookie |
| `/auth/me/` | GET | Yes | Returns `{username}` |
| `/cameras/` | GET | Yes | List cameras |
| `/cameras/` | POST | Yes | Create camera |
| `/cameras/{id}/` | GET | Yes | Get camera |
| `/cameras/{id}/` | PUT/PATCH | Yes | Replace/update camera |
| `/cameras/{id}/` | DELETE | Yes | Delete camera |
| `/cameras/{id}/start/` | POST | Yes | Enqueue recording start |
| `/cameras/{id}/stop/` | POST | Yes | Enqueue recording stop |
| `/cameras/{id}/status/` | GET | Yes | Get recording status for one camera |
| `/cameras/{id}/errors/` | GET | Yes | Get recent failed recordings for one camera |
| `/cameras/{id}/snapshot/` | GET | Yes | Serve latest camera snapshot JPEG |
| `/cameras/statuses/` | GET | Yes | Get recording status for all cameras |
| `/cameras/events/` | GET | Yes | SSE stream for real-time status updates |
| `/recordings/` | GET | Yes | List recordings (`?camera_id=` filter) |
| `/recordings/{id}/` | GET | Yes | Get recording metadata |
| `/recordings/{id}/` | DELETE | Yes | Delete recording + files from disk |
| `/recordings/{id}/stream/` | GET | Yes | Stream MP4 (supports byte ranges) |
| `/recordings/{id}/download/` | GET | Yes | Download MP4 as attachment |
| `/recordings/{id}/get_gif/` | GET | Yes | Get/generate GIF |
| `/recordings/gifs/{id}/file/` | GET | Yes | Serve GIF file (or enqueue generation) |
| `/recordings/gifs/list/` | GET | Yes | Paginated list of recordings with GIFs (`?camera_id=` filter) |
| `/recordings/cleanup/{days}/` | DELETE | Yes | Delete recordings older than N days (0 = all) |
| `/health/` | GET | No | Health check |

## Frontend Routes

| Path | Component | Guard |
|------|-----------|-------|
| `/login` | LoginComponent | `publicGuard` (redirects to `/` if logged in) |
| `/` | RecordingsComponent | `authGuard` (redirects to `/login` if not) |
| `/recordings` | redirect to `/` | — |
| `/cameras` | CamerasComponent | `authGuard` |

## Frontend Services

| Service | Purpose |
|---------|---------|
| `ApiService` | All HTTP calls, base URL `/api`, trailing slashes on all URLs |
| `AuthService` | Server-verified **Session** state (`ensureSession()`, memoized per load), `username` (display), login/logout, `handleSessionExpired()` |
| `SseService` | EventSource SSE with auto-reconnect, `statuses` signal for real-time camera status |

## Environment Variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `MONGO_IMAGE` | No | `mongo:4.4.18` | MongoDB image override (useful on hosts that support newer Mongo) |
| `MONGODB_URI` | No | `mongodb://mongo:27017/monitocam?replicaSet=rs0` | MongoDB connection string |
| `AUTH_USERNAME` | Yes | `admin` | Login username |
| `AUTH_PASSWORD` | Yes | `admin` | Login password |
| `NEST_JWT_SECRET_KEY` | Yes | `change-me-in-production` | Nest JWT signing key |
| `NEST_REDIS_DB` | No | `1` | Redis DB used by Nest status/queues |
| `NEST_STATUS_CHANNEL` | No | `monitocam:status:nest` | Redis pub/sub channel for camera status |
| `NEST_QUEUE_PREFIX` | No | `nest` | BullMQ queue prefix |
| `NEST_COOKIE_SECURE` | No | `false` | Set cookie `Secure` flag (enable behind HTTPS) |
| `REDIS_URL` | No | `redis://redis:6379/<NEST_REDIS_DB>` | Redis connection URL |
| `RECORDINGS_PATH` | No | `/var/lib/monitocam/recordings` | Where media files are stored |
| `TIME_ZONE` | No | `Europe/Madrid` | Timezone for local timestamps/filenames |
| `FRAGMENT_DURATION` | No | `1800` | Fragment length in seconds |
| `GIF_TARGET_DURATION` | No | `30` | GIF target duration in seconds |
| `GIF_FPS` | No | `24` | GIF frames per second |
| `API_UPSTREAM` | No | auto-detect | Optional nginx upstream override (`host[:port][/path]`) |

## File Structure

```
monitocam/
├── docker-compose.yml          # Services/profiles: nest, prod (Redis + nginx always available)
├── docker-compose.override.yml # Dev: serves frontend/dist from host
├── Dockerfile.nest             # Node 22-alpine + ffmpeg, runs nest-api by default
├── Dockerfile.frontend         # Node 22 build → Nginx serve (multi-stage)
├── nginx.conf                  # Reverse proxy: /api/ → nest-api, / → Angular SPA, SSE support
├── scripts/nginx-upstream.sh   # Detects Nest API upstream via Docker DNS at container start
├── monitocam.service          # Host systemd unit for `--profile nest up -d`
├── .env.example                # Required env vars template
├── nest-backend/
│   ├── README.md               # Nest profiles, env vars, queues and worker layout
│   ├── package.json            # Nest/Jest scripts and dependencies
│   ├── src/
│   │   ├── main.ts             # Nest API bootstrap
│   │   ├── configure-app.ts    # Cookie parser + global `/api` prefix
│   │   ├── app.module.ts       # Root module
│   │   ├── config/             # Env validation and config tokens
│   │   ├── auth/               # Login/logout/me, session service and guard
│   │   ├── cameras/            # Camera CRUD/actions, status and SSE
│   │   ├── recordings/         # Recording/GIF/cleanup controllers and services
│   │   ├── health/             # Health check
│   │   ├── maintenance/        # Daily cleanup scheduler and processor
│   │   ├── database/           # Mongo connection, schemas, repositories, timestamps
│   │   ├── state/              # Redis status store + BullMQ queue integration
│   │   └── workers/            # Recorder/media/scheduler workers and process runtime
│   └── test/                   # Jest/supertest specs + compose contract test
└── frontend/
    ├── src/
    │   ├── main.ts             # Bootstrap with router, httpClient, AuthService
    │   └── app/
    │       ├── app.routes.ts   # /login, /, /recordings, /cameras
    │       ├── app.component.ts
    │       ├── models/
    │       │   ├── camera.model.ts
    │       │   └── recording.model.ts
    │       ├── services/
    │       │   ├── api.service.ts      # All HTTP calls, base URL /api, trailing slashes
    │       │   ├── api.service.spec.ts # 16 tests: cameras, recordings, auth, URL helpers
    │       │   ├── sse.service.ts      # EventSource SSE with auto-reconnect, statuses signal
    │       │   └── sse.service.spec.ts # 7 tests: connect, disconnect, message handling, listeners
    │       ├── core/
    │       │   ├── auth.service.ts     # Session state (ensureSession/handleSessionExpired)
    │       │   ├── auth.guard.ts       # authGuard, publicGuard (async — await ensureSession)
    │       │   └── auth.interceptor.ts # withCredentials + 401 → handleSessionExpired (skips /auth/me/, /auth/login/)
    │       └── features/
    │           ├── auth/login.component.ts
    │           ├── cameras/
    │           │   ├── cameras.component.ts
    │           │   └── cameras.component.spec.ts  # 5 tests: create, load, SSE, toggle
    │           └── recordings/
    │               ├── recordings.component.ts
    │               └── recordings.component.spec.ts  # 7 tests: header, refresh, format helpers
```

## Key Design Decisions

1. **No database users** — Auth is env-var based (`AUTH_USERNAME`/`AUTH_PASSWORD`). JWT claims carry `user_id=1` and `username`; the Session guard validates the signed token.

2. **Redis for cross-container state** — Recording status is stored in Redis (not in-memory) because the API and workers run in separate containers. Worker process registries are per-process, but `recording_status` is shared via Redis.

3. **Stale status cleanup** — On recorder worker startup, `WorkerStartup` clears Nest-owned `nest:recording:{id}` keys from Redis to prevent false "recording" status after restarts.

4. **Continuous recording chain** — After a fragment finishes, the recorder enqueues the next `start-recording` job. On failure, the recording is kept as `failed` and a 30s retry delay precedes the next attempt. GIF is generated synchronously in the recording worker.

5. **Fragment-based recording** — ffmpeg writes 30-minute fragments (`-t 1800`). Each fragment creates a separate `Recording` record. The `-movflags +frag_keyframe+empty_moov+default_base_moof` flags enable progressive MP4 (streamable before download completes).

6. **Dynamic GIF speed** — `speed = max(1, floor(video_duration / gif_target_duration))` instead of fixed 4x. The whole recording is captured as a timelapse. Timeout scales with video length.

7. **SSE over WebSockets** — Unidirectional status updates don't need bidirectional communication. SSE is simpler. Redis pub/sub is used for broadcasting.

8. **UID 1000** — `node:22-alpine` already provides UID/GID 1000 (`node`). The shared recordings volume must be writable by that UID.

9. **Nginx selects the API upstream** — at container start `scripts/nginx-upstream.sh` detects Docker DNS (`nest-api`) and exports `API_UPSTREAM` (`host[:port][/path]`); an explicit override wins. Nginx uses Docker's resolver on every request, so a recreated API container does not leave a stale IP cached. `/api/` is stripped and proxied to `nest-api:8585/api`, preserving Nest's global prefix.

10. **Trailing slashes required** — Frontend and backend routes use trailing slashes consistently; keep them when adding endpoints.

11. **Configurable timezone** — `TIME_ZONE` env var with `Europe/Madrid` default. Timestamps are stored as UTC ISO values and presentation timestamps keep the configured zone offset.

12. **Worker-specific responsibilities** — `nest-recorder` owns ffmpeg recording/snapshots, `nest-media` owns on-demand GIF jobs, and `nest-scheduler` owns repeatable cleanup registration and execution.

## Running

```bash
# Development / local stack (plain up starts only Redis + nginx)
cp .env.example .env
docker compose --profile nest up -d
# Frontend: http://localhost:80
# API direct: http://localhost:8585/api
# API via nginx: http://localhost/api/

# Production
cp .env.example .env
# Edit .env with real secrets
docker compose --profile nest up -d
# For SSL: docker compose --profile nest --profile prod run certbot
```

## Tests

```bash
# Nest backend (from host — no Docker needed)
cd nest-backend && npm test

# Compose/nginx contract (from host — no Docker needed)
cd nest-backend && npm run test:compose

# Frontend (from host — no Docker needed)
cd frontend && npx ng test --watch=false --browsers=ChromeHeadlessCI
```

The Nest suite runs 170 tests (10 MongoDB replica-set tests are opt-in, run with
`npm run test:repositories`); the Angular suite adds 65 tests.

## Git Conventions

- **Author:** Cristian Martín <coal182@gmail.com>
- **Commits per task**, no auto-push
- **Main branch** only
