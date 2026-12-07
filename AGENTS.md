# AGENTS.md — MonitoCam

## Quick Start

Read `GLOSSARY.md` for full project context, glossary, architecture, and file structure.

## Tech Stack

- **Backend:** NestJS 11 + BullMQ + MongoDB + Redis (single backend, `nest` profile)
- **Frontend:** Angular 21 (TypeScript)
- **Infra:** Docker Compose (profiles: `nest`, `prod`) + Nginx

## Running

```bash
# Plain `docker compose up -d` starts only Redis + nginx.
docker compose --profile nest up -d     # Nest stack (API + workers + Mongo)
docker compose logs nest-api            # Nest API logs
docker compose logs nest-recorder       # Recording worker logs
```

- Frontend: `http://localhost:80`
- API direct: Nest `http://localhost:8585/api` (global `/api` prefix)
- API via nginx: `http://localhost/api/`
- Health: `http://localhost/health/`
- nginx selects the Nest API via Docker DNS at start and re-resolves its IP on every request, so API container restarts do not need an nginx restart; `API_UPSTREAM` is an optional override
- MongoDB has `restart: unless-stopped`: after a host reboot it comes back instead of leaving the Nest workers crash-looping
- `monitocam.service` boots the stack with `--profile nest up -d`

## Testing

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

## Key Files

| File | Purpose |
|------|---------|
| `GLOSSARY.md` | Full glossary, architecture, data flows, API docs |
| `nest-backend/README.md` | Profiles, env vars, queues and worker layout |
| `nest-backend/src/config/app-config.ts` | Validated env config (RECORDINGS_PATH, FRAGMENT_DURATION=1800, GIF_TARGET_DURATION=30, GIF_FPS=24, TIME_ZONE) |
| `nest-backend/src/workers/recording.processor.ts` | ffmpeg recording chain and filename sanitizing |
| `nest-backend/src/workers/gif.service.ts` | GIF generation (dynamic speed, timeout) |
| `nest-backend/src/workers/process-spawner.ts` | Fakeable seam for every ffmpeg/snapshot child process |
| `nest-backend/src/workers/worker-runtime.ts` | Status reset on boot and graceful worker shutdown |
| `nest-backend/src/state/redis-recording-status.store.ts` | Redis status cache + pub/sub (shared between containers) |
| `nest-backend/src/state/bullmq-job-queues.ts` | Queue producers and job dispatch |
| `nest-backend/src/state/job-names.ts` | Job names shared by producers, processors and schedulers |
| `nest-backend/src/cameras/` | Cameras controller/service + SSE (`camera-events.controller.ts`) |
| `nest-backend/src/recordings/` | Recordings, GIF delivery and cleanup endpoints |
| `nest-backend/src/auth/` | Session guard, login/logout and JWT signing |
| `nest-backend/src/database/mongo/` | Mongoose schemas and repositories |
| `nest-backend/src/configure-app.ts` | Shared bootstrap (cookie parser, `/api` global prefix) |
| `frontend/src/app/services/sse.service.ts` | EventSource SSE with auto-reconnect, statuses signal |
| `docker-compose.yml` | Production services and `nest`/`prod` profiles |
| `docker-compose.override.yml` | Dev override (serves `frontend/dist` from the host) |
| `nginx.conf` | Reverse proxy, SPA fallback and per-request upstream resolution |
| `scripts/nginx-upstream.sh` | Detects `nest-api` at container start |
| `monitocam.service` | Host systemd unit (`docker compose --profile nest up -d`) |

## Conventions

- **Author:** Cristian Martín <coal182@gmail.com>
- **Commits per task**, no auto-push
- **Main branch** only
- **Trailing slashes required** on all API URLs
- **Global `/api` prefix** — controllers are declared without it and nginx preserves it when proxying
- **Recording status is in Redis**, not in-memory — API and workers are separate containers; Nest uses DB 1 + `nest:` prefix
- **UID 1000** — `node:22-alpine` already owns UID/GID 1000 and owns the recordings volume
- **Private helper naming** follows the existing Nest style (`WorkerStartup`, `cleanupCutoff`, `sanitizeCameraName`)
- **After each frontend feature/fix**: run `cd frontend && npm run build` to confirm production build succeeds, then `docker restart monitocam-nginx-1` to serve the new assets

## Testing Conventions

- **Jest + supertest** for HTTP, worker and repository suites in `nest-backend/test`
- **`mongodb-memory-server`** backs the Mongo repository tests; replica-set tests are opt-in
- **`node --test`** runs `nest-backend/test/compose.test.js`, which checks the Compose profiles, the nginx upstream contract and the absence of removed stacks
- **Frontend tests** use `HttpClientTestingModule` with `HttpTestingController` — always flush requests after `detectChanges()`
- **`await fixture.whenStable()`** needed after flushing async HTTP in component tests

## Common Tasks

### Add a new endpoint
1. Add the route to the owning controller (`cameras`, `recordings`, `auth` or `health`) with a trailing slash
2. Register any new provider in its module
3. Frontend: add method in `api.service.ts` with trailing slash
4. Add a test in `nest-backend/test/{domain}.e2e-spec.ts`

### Add a queue job
1. Add the job name in `src/state/job-names.ts`
2. Enqueue it from `src/state/bullmq-job-queues.ts` (queues: `recordings`, `media`, `maintenance`)
3. Implement the processor in `src/workers/` and register it in the matching worker module
4. A new worker role needs its own `*-main.ts` entrypoint and a Compose service using it
5. Add a test in `nest-backend/test/workers.spec.ts` or the matching processor spec

### Debug recording issues
```bash
docker compose logs nest-recorder | grep -i "record\|ffmpeg\|error"
docker compose exec mongo mongo monitocam --quiet --eval 'printjson(db.cameras.find().toArray())'
```

### Reset Redis recording statuses
Happens automatically on recorder worker start (`WorkerStartup`). It only clears
keys owned by this stack (`NEST_REDIS_DB=1`, `nest:` prefix). Manual inspection:
```bash
docker compose exec redis redis-cli -n 1 --scan --pattern 'nest:*'
```

### Run tests locally (no Docker)
```bash
cd nest-backend && npm test
cd frontend && npx ng test --watch=false --browsers=ChromeHeadlessCI
```

## Agent skills

### Issue tracker

Issues and specs live in this repo's GitHub Issues (`coal182/monitocam`), managed with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

The five canonical triage roles map to GitHub labels with the same names. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` at the repo root and ADRs in `docs/adr/`. See `docs/agents/domain.md`.
