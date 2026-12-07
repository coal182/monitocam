# MonitoCam

IP camera video surveillance system with continuous recording and animated GIF previews.

## Features

- Continuous recording of IP cameras via RTSP
- 30-minute video fragments in MP4 format
- Animated GIF timelapse previews for each recording
- Real-time recording status via Server-Sent Events (SSE)
- Angular 21 web interface
- JWT authentication with HttpOnly cookies
- Django 5 + Django REST Framework (rollback stack)
- Parallel NestJS 11 backend behind the same Angular API contract
- Celery / BullMQ for background tasks (recording, GIFs, cleanup)
- PostgreSQL + Redis
- Docker Compose deployment
- Nginx reverse proxy
- Configurable timezone (default: Europe/Madrid)

## Requirements

- Docker and Docker Compose

## Installation

### Development

```bash
cp .env.example .env
# Plain `docker compose up -d` starts only Redis + nginx. Pick a backend:
docker compose --profile django up -d    # Django rollback stack
# or: docker compose --profile nest up -d # Nest stack

# nginx detects the active backend and re-resolves its IP per request;
# no API_UPSTREAM edit or nginx restart is needed when a backend container restarts.
# API direct: Django http://localhost:8585  |  Nest http://localhost:8585/api
# API via nginx (either profile): http://localhost/api/
# Frontend: http://localhost:80
# Health: http://localhost/health/
```

### Production

```bash
cp .env.example .env
# Edit .env with secure values
docker compose --profile django up -d
# For SSL: docker compose --profile django --profile prod run certbot
```

### Rolling back from Nest to Django

```bash
docker compose --profile nest down
docker compose --profile django up -d
cd backend && python -m pytest tests/ -q
```

The Nest profile uses MongoDB, `NEST_JWT_SECRET_KEY` and isolated Redis keys/queues;
no Django code or frontend change is required for rollback. See
[`DEVIATIONS.md`](DEVIATIONS.md) for the seven approved differences and
`scripts/response-diff.sh --help` for the HTTP comparison script.

## Configuration

### Environment Variables (.env)

```bash
# API_UPSTREAM=api:8585                  # optional override; nginx auto-detects
DB_PASSWORD=postgres
AUTH_USERNAME=admin
AUTH_PASSWORD=admin
# Django falls back to `django-insecure-change-me-in-production`; Compose does
# not forward DJANGO_SECRET_KEY to its Django services.
DJANGO_SECRET_KEY=change-me-in-production
NEST_JWT_SECRET_KEY=change-me-in-production # Nest-only signing key
# NEST_REDIS_DB=1
# NEST_STATUS_CHANNEL=monitocam:status:nest
# NEST_QUEUE_PREFIX=nest
# TIME_ZONE=Europe/Madrid
```

`JWT_SECRET_KEY` is still forwarded by Compose for compatibility, but Django
reads `DJANGO_SECRET_KEY` into `SECRET_KEY` (default:
`django-insecure-change-me-in-production`) and does not sign JWTs with
`JWT_SECRET_KEY`. Nest uses `NEST_JWT_SECRET_KEY` exclusively.

### Recording Settings

`backend/config/settings/base.py`:

```python
RECORDINGS_PATH = "/var/lib/monitocam/recordings"
FRAGMENT_DURATION = 1800  # 30 minutes
GIF_TARGET_DURATION = 30  # speed auto-calculated
GIF_FPS = 24
TIME_ZONE = "Europe/Madrid"
```

## Docker Architecture

```
┌─────────────┐     ┌─────────────┐
│   nginx     │────▶│    api      │
│  (proxy)    │     │  (Django)   │
└─────────────┘     └──────┬──────┘
                           │
              ┌────────────┼────────────┐
              │            │            │
        ┌─────▼─────┐ ┌────▼────┐ ┌────▼────┐
        │  postgres  │ │  redis  │ │ celery  │
        │   (DB)     │ │(broker+ │ │ (worker)│
        └───────────┘ │ pub/sub)│ └─────────┘
                      └─────────┘
```

| Service | Profile | Role | Details |
|---------|---------|------|---------|
| `postgres` | `django` | Database | PostgreSQL 16 |
| `redis` | both | Cache + broker + pub/sub | Redis 7 |
| `api` | `django` | Django app | Uvicorn ASGI, port 8585 |
| `celery-worker` | `django` | Background tasks | `--concurrency=2 --pool=prefork` |
| `celery-beat` | `django` | Periodic tasks | Daily cleanup |
| `mongo`, `mongo-init` | `nest` | Database + replica-set init | MongoDB 8 |
| `nest-api` | `nest` | NestJS app | Port 8585, global `/api` prefix |
| `nest-recorder` | `nest` | Recording worker | BullMQ `recordings`, concurrency 2 |
| `nest-media` | `nest` | GIF worker | BullMQ `media`, concurrency 1 |
| `nest-scheduler` | `nest` | Cleanup scheduler | BullMQ `maintenance`, concurrency 1 |
| `nginx` | both | Reverse proxy + SPA | Detects the active backend via Docker DNS; `API_UPSTREAM` is an optional override |

## API Endpoints

| Endpoint | Method | Auth | Description |
|----------|--------|------|-------------|
| `/auth/login/` | POST | No | Login |
| `/auth/logout/` | POST | No | Logout |
| `/auth/me/` | GET | Yes | Current user |
| `/cameras/` | GET/POST | Yes | List/create cameras |
| `/cameras/{id}/` | GET/DELETE | Yes | Get/delete camera |
| `/cameras/{id}/start/` | POST | Yes | Start recording |
| `/cameras/{id}/stop/` | POST | Yes | Stop recording |
| `/cameras/{id}/status/` | GET | Yes | Recording status |
| `/cameras/statuses/` | GET | Yes | All cameras status |
| `/cameras/events/` | GET | Yes | SSE real-time status |
| `/recordings/` | GET | Yes | List recordings |
| `/recordings/{id}/` | DELETE | Yes | Delete recording + files |
| `/recordings/{id}/stream/` | GET | Yes | Stream MP4 |
| `/recordings/{id}/download/` | GET | Yes | Download MP4 |
| `/recordings/{id}/get_gif/` | GET | Yes | Get/generate GIF |
| `/recordings/gifs/{id}/file/` | GET | Yes | Serve GIF |
| `/recordings/gifs/list/` | GET | Yes | List GIFs |
| `/recordings/cleanup/{days}/` | DELETE | Yes | Cleanup (0 = all) |
| `/health/` | GET | No | Health check |

## Tests

```bash
# Backend (no Docker needed)
cd backend && python -m pytest tests/ -v

# Frontend (no Docker needed)
cd frontend && npx ng test --watch=false --browsers=ChromeHeadlessCI

# Nest parity suite (no Docker needed)
cd nest-backend && npm test

# From Docker (Django rollback stack)
docker compose --profile django exec api python -m pytest tests/ -v
```

124 tests: 59 Django backend + 65 Angular frontend. The Nest suite adds
152 passing tests (10 MongoDB replica-set tests are opt-in/skipped locally).

## Celery

- **celery-worker**: Recording + GIF tasks (`--concurrency=2`)
- **celery-beat**: Daily cleanup

Queues: `recordings`, `media`, `maintenance`. Nest uses the same queue names
with the `nest` prefix; recorder concurrency is 2, media/scheduler are 1.

### Continuous Recording Chain

Fragment finishes → GIF generated → next fragment starts automatically.
On failure: 30s retry delay → next attempt.

## Troubleshooting

```bash
docker compose logs celery-worker | grep -i "record\|ffmpeg\|error"
docker compose exec redis redis-cli FLUSHDB  # Reset statuses
```
