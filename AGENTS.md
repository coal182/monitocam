# AGENTS.md — MonitoCam

## Quick Start

Read `GLOSSARY.md` for full project context, glossary, architecture, and file structure.

## Tech Stack

- **Backend:** Django 5 + DRF + Celery + PostgreSQL + Redis (rollback stack)
- **Parallel backend:** NestJS 11 + BullMQ + MongoDB + Redis (`nest` profile)
- **Frontend:** Angular 21 (TypeScript)
- **Infra:** Docker Compose (profiles: `django`, `nest`, `harness`, `prod`) + Nginx

## Running

```bash
# Plain `docker compose up -d` starts only Redis + nginx. Pick a backend:
docker compose --profile django up -d   # Django rollback stack
docker compose --profile nest up -d     # Nest migration stack
docker compose logs api                 # Django API logs
docker compose logs nest-api            # Nest API logs
docker compose logs celery-worker       # Django worker logs
```

- Frontend: `http://localhost:80`
- API direct: Django `http://localhost:8585`, Nest `http://localhost:8585/api`
  (global `/api` prefix); both reach the same API via `http://localhost/api/`
- Health: `http://localhost/health/`
- nginx selects the active backend via Docker DNS at start and re-resolves its IP on every request, so backend container restarts do not need an nginx restart; `API_UPSTREAM` is an optional override
- MongoDB has `restart: unless-stopped`: after a host reboot it comes back instead of leaving the Nest workers crash-looping
- Rollback to Django: `docker compose --profile nest down` then
  `docker compose --profile django up -d`
- Approved behavioral differences and the HTTP comparison script:
  `DEVIATIONS.md` and `scripts/response-diff.sh --help`

## Testing

```bash
# Backend (from host — no Docker needed)
cd backend && python -m pytest tests/ -v

# Frontend (from host — no Docker needed)
cd frontend && npx ng test --watch=false --browsers=ChromeHeadlessCI

# Nest parity (no Docker needed)
cd nest-backend && npm test
```

124 tests total: 59 backend + 65 frontend.

## Key Files

| File | Purpose |
|------|---------|
| `GLOSSARY.md` | Full glossary, architecture, data flows, API docs |
| `DEVIATIONS.md` | The seven approved Django → Nest differences |
| `scripts/response-diff.sh` | Curl-based HTTP parity check (never starts/stops containers) |
| `nest-backend/README.md` | Nest profiles, env vars, queues and manual harness checklist |
| `backend/config/settings/base.py` | Core Django settings (RECORDINGS_PATH, FRAGMENT_DURATION, GIF_TARGET_DURATION=30, GIF_FPS=24, TIME_ZONE) |
| `backend/cameras/services/recorder.py` | ffmpeg process management (RecorderService) |
| `backend/cameras/services/recording_status.py` | Redis cache + pub/sub for recording status (shared between containers) |
| `backend/cameras/tasks.py` | Refactored task helpers: _get_and_validate_camera, _create_recording, _wait_for_ffmpeg, _finalize_recording, _generate_gif, _chain_next_recording |
| `backend/config/celery.py` | Celery config, task routes, beat schedule |
| `backend/accounts/` | Auth app (NOT "auth" — Django conflict) |
| `frontend/src/app/services/sse.service.ts` | EventSource SSE with auto-reconnect, statuses signal |
| `docker-compose.yml` | Production services |
| `docker-compose.override.yml` | Dev overrides (live reload, debug) |

## Conventions

- **Author:** Cristian Martín <coal182@gmail.com>
- **Commits per task**, no auto-push
- **Main branch** only
- **Trailing slashes required** on all API URLs (Django `APPEND_SLASH=True`)
- **App name is `accounts`**, not `auth` (Django conflict with `django.contrib.auth`)
- **JWT signing keys differ** — Django uses `DJANGO_SECRET_KEY` (`JWT_SECRET_KEY` is legacy/unused); Nest uses `NEST_JWT_SECRET_KEY`
- **Recording status is in Redis**, not in-memory — API and Celery worker are separate containers; Nest uses DB 1 + `nest:` prefix
- **UID 1000** (`appuser`) in `Dockerfile.backend` owns the recordings volume
- **Python imports inside functions** — Django convention for avoiding circular imports
- **Underscore prefix** for private helper functions (`_get_and_validate_camera`, etc.)
- **After each frontend feature/fix**: run `cd frontend && npm run build` to confirm production build succeeds, then `docker restart monitocam-nginx-1` to serve the new assets

## Testing Conventions

- **Autouse fixtures** in `conftest.py` mock Celery `.delay()` calls and Redis cache — no local Redis/Celery needed
- **`pytest-django`** provides Django test fixtures (`client`, `db`, `auth_client`)
- **`AUTH_USERNAME`/`AUTH_PASSWORD`** forced to `"testuser"`/`"testpass"` in conftest.py if not set
- **Frontend tests** use `HttpClientTestingModule` with `HttpTestingController` — always flush requests after `detectChanges()`
- **`await fixture.whenStable()`** needed after flushing async HTTP in component tests

## Common Tasks

### Add a new Django app
1. Create `backend/{app_name}/` with models, views, serializers, urls, apps.py
2. Add to `INSTALLED_APPS` in `config/settings/base.py`
3. Add URL pattern in `config/urls.py`
4. Run `python manage.py makemigrations && python manage.py migrate`

### Add a new Celery task
1. Create task in `{app}/tasks.py` with `@shared_task(queue="...")`
2. Add route in `config/celery.py` → `app.conf.task_routes`
3. Available queues: `recordings`, `media`, `maintenance`
4. Mock `.delay()` in `conftest.py` autouse fixture if task is dispatched from signals/views

### Add a new endpoint
1. Create view in `{app}/views.py`
2. Add URL pattern in `{app}/urls.py` (trailing slash required)
3. Add route in `config/urls.py` if new app
4. Frontend: add method in `api.service.ts` with trailing slash
5. Add test in `tests/test_{app}.py`

### Debug recording issues
```bash
docker compose logs celery-worker | grep -i "record\|ffmpeg\|error"
docker compose exec api python manage.py shell -c "from cameras.models import Camera; print(Camera.objects.all())"
```

### Reset Redis recording statuses
Happens automatically on celery-worker restart (worker_ready signal). Manual:
```bash
docker compose exec redis redis-cli FLUSHDB
```
Nest uses a separate Redis DB/prefix (`NEST_REDIS_DB=1`, `nest:recording:`),
so the Django reset above does not affect it.

### Run tests locally (no Docker)
```bash
cd backend && python -m pytest tests/ -v
cd frontend && npx ng test --watch=false --browsers=ChromeHeadlessCI
```

## Agent skills

### Issue tracker

Issues and specs live in this repo's GitHub Issues (`coal182/monitocam`), managed with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

The five canonical triage roles map to GitHub labels with the same names. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` at the repo root and ADRs in `docs/adr/`. See `docs/agents/domain.md`.
