# MonitoCam

IP camera video surveillance system with continuous recording and animated GIF previews.

## Features

- Continuous recording of IP cameras via RTSP
- 30-minute video fragments in MP4 format
- Animated GIF timelapse previews for each recording
- Real-time recording status via Server-Sent Events (SSE)
- Angular 21 web interface
- JWT authentication with HttpOnly cookies
- NestJS 11 backend (global `/api` prefix)
- BullMQ for background tasks (recording, GIFs, cleanup)
- MongoDB + Redis
- Docker Compose deployment
- Nginx reverse proxy
- Configurable timezone (default: Europe/Madrid)

## Requirements

- Docker and Docker Compose

## Installation

### Development

```bash
cp .env.example .env
# Plain `docker compose up -d` starts only Redis + nginx.
docker compose --profile nest up -d

# nginx detects the Nest API via Docker DNS and re-resolves its IP per request;
# no API_UPSTREAM edit or nginx restart is needed when the API container restarts.
# API direct: Nest http://localhost:8585/api
# API via nginx: http://localhost/api/
# Frontend: http://localhost:80
# Health: http://localhost/health/
```

### Production

```bash
cp .env.example .env
# Edit .env with secure values
docker compose --profile nest up -d
# For SSL: docker compose --profile nest --profile prod run certbot
```

`monitocam.service` starts the stack on boot with `--profile nest up -d`;
copy it to `/etc/systemd/system/` after editing the paths for your host.

## Configuration

### Environment Variables (.env)

```bash
# API_UPSTREAM=nest-api:8585/api        # optional override; nginx auto-detects
AUTH_USERNAME=admin
AUTH_PASSWORD=admin
NEST_JWT_SECRET_KEY=change-me-in-production # Session signing key
# NEST_REDIS_DB=1
# NEST_STATUS_CHANNEL=monitocam:status:nest
# NEST_QUEUE_PREFIX=nest
# MONGO_IMAGE=mongo:4.4.18
# TIME_ZONE=Europe/Madrid
```

### Recording Settings

Environment variables read by `nest-backend/src/config/app-config.ts`:

```text
RECORDINGS_PATH=/var/lib/monitocam/recordings
FRAGMENT_DURATION=1800   # 30 minutes
GIF_TARGET_DURATION=30   # speed auto-calculated
GIF_FPS=24
TIME_ZONE=Europe/Madrid
```

## Docker Architecture

```
┌─────────────┐     ┌──────────────────┐
│   nginx     │────▶│    nest-api      │
│  (proxy)    │     │  (NestJS :8585)  │
└─────────────┘     └────────┬─────────┘
                             │
                ┌────────────┼─────────────┐
                │            │             │
          ┌─────▼─────┐ ┌────▼────┐  ┌─────▼──────┐
          │   mongo   │ │  redis  │  │ nest-*     │
          │   (DB)    │ │(queues+ │  │ workers    │
          │           │ │ pub/sub)│  │ (BullMQ)   │
          └───────────┘ └─────────┘  └────────────┘
```

| Service | Profile | Role | Details |
|---------|---------|------|---------|
| `redis` | none | Queues + status pub/sub | Redis 7, DB 1 for Nest |
| `mongo`, `mongo-init` | `nest` | Database + replica-set init | MongoDB 4.4.18 by default (`MONGO_IMAGE` override) |
| `nest-api` | `nest` | NestJS app | Port 8585, global `/api` prefix |
| `nest-recorder` | `nest` | Recording worker | BullMQ `recordings`, concurrency 2 |
| `nest-media` | `nest` | GIF worker | BullMQ `media`, concurrency 1 |
| `nest-scheduler` | `nest` | Cleanup scheduler | BullMQ `maintenance`, concurrency 1 |
| `nginx` | none | Reverse proxy + SPA | Auto-detects `nest-api` via Docker DNS and re-resolves it per request; `API_UPSTREAM` is an optional override |

## API Endpoints

All routes live under the global `/api` prefix (e.g. `http://localhost/api/cameras/`).

| Endpoint | Method | Auth | Description |
|----------|--------|------|-------------|
| `/auth/login/` | POST | No | Login |
| `/auth/logout/` | POST | No | Logout |
| `/auth/me/` | GET | Yes | Current user |
| `/cameras/` | GET/POST | Yes | List/create cameras |
| `/cameras/{id}/` | GET/DELETE | Yes | Get/delete camera (also deletes its media) |
| `/cameras/{id}/start/` | POST | Yes | Start recording |
| `/cameras/{id}/stop/` | POST | Yes | Stop recording |
| `/cameras/{id}/status/` | GET | Yes | Recording status |
| `/cameras/statuses/` | GET | Yes | All cameras status |
| `/cameras/events/` | GET | Yes | SSE real-time status |
| `/recordings/` | GET | Yes | List recordings |
| `/recordings/{id}/` | DELETE | Yes | Delete recording + files |
| `/recordings/{id}/stream/` | GET | Yes | Stream MP4 (supports `Range`) |
| `/recordings/{id}/download/` | GET | Yes | Download MP4 |
| `/recordings/{id}/get_gif/` | GET | Yes | Get/generate GIF |
| `/recordings/gifs/{id}/file/` | GET | Yes | Serve GIF |
| `/recordings/gifs/list/` | GET | Yes | List GIFs |
| `/recordings/cleanup/{days}/` | DELETE | Yes | Cleanup (0 = all) |
| `/health/` | GET | No | Health check |

## Tests

```bash
# Nest backend + compose contract (no Docker needed)
cd nest-backend && npm test
cd nest-backend && npm run test:compose

# Frontend (no Docker needed)
cd frontend && npx ng test --watch=false --browsers=ChromeHeadlessCI
```

The Nest suite covers the API, workers, queue scheduling and the Compose/nginx
contract; the Angular suite adds 65 component and service tests. The optional
MongoDB replica-set tests run with `npm run test:repositories` when a local
Mongo is available.

## Queues

- **nest-recorder**: recording tasks (BullMQ `recordings`, concurrency 2)
- **nest-media**: GIF generation (BullMQ `media`, concurrency 1)
- **nest-scheduler**: playback cleanup (BullMQ `maintenance`, concurrency 1)

Queue names are prefixed with `nest` (`NEST_QUEUE_PREFIX`).

### Continuous Recording Chain

Fragment finishes → GIF generated → next fragment starts automatically.
On failure: 30s retry delay → next attempt.

## Troubleshooting

```bash
docker compose logs nest-recorder | grep -i "record\|ffmpeg\|error"
docker compose exec redis redis-cli -n 1 --scan --pattern 'nest:*'  # inspect statuses
```
