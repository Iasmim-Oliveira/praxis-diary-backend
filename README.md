# Praxis Diary — Backend

A secure and observable REST API for a scheduling and client management platform for small businesses (clinics, salons, consultancies: anyone who works by appointment).

Built with **NestJS**, **PostgreSQL**, **Redis**, **Prometheus** and **Grafana** as my final-year project in Information Systems (top grade). The focus is not the CRUD itself, but what a production API needs around it: authentication, authorization, abuse protection, data consistency under concurrency, and observability.

## Highlights

- **Password hashing with argon2id** (OWASP recommended) instead of bcrypt
- **Stateless JWT auth**: short-lived access tokens (15 min) + refresh tokens (7 days)
- **Role-based access control (ADMIN / USER)**, with the role carried in the token so authorization needs no database lookup
- **Redis-backed rate limiting**, shared across API instances: 100 req/min per IP and route, and 5 req/min on login and register
- **No double bookings, even under concurrency**: a PostgreSQL exclusion constraint on the appointment time range, plus an application pre-check that returns a clear `409`
- **Concurrency-safe invariants**: exactly one first ADMIN under parallel sign-ups (advisory lock), and the last ADMIN can never be removed
- **Structured JSON logs** (pino), correlated by `X-Request-Id`
- **Prometheus metrics**, including business metrics (failed logins, business rules blocking operations), protected by a token in production
- **Grafana dashboard provisioned as code**: it comes up with `docker compose up`
- **Architecture Decision Records** for every major decision, with the alternatives and trade-offs

## Request pipeline

Every request goes through three global guards, in this order. Throttled requests are rejected with `429` before any token check or password hashing happens.

```mermaid
flowchart LR
    R[Request] --> T[ThrottlerGuard<br/>rate limit · Redis]
    T --> J[JwtAuthGuard<br/>access token]
    J --> RO[RolesGuard<br/>RBAC]
    RO --> V[ValidationPipe<br/>DTOs]
    V --> C[Controller → Service → Prisma]
    C --> DB[(PostgreSQL<br/>exclusion constraint)]
```

## Results

Two experiments, both reproducible with the scripts in [`load-tests/`](load-tests/) and watched live in Grafana:

| Experiment | Result |
|---|---|
| **Load test** (k6, 20 virtual users, 5 min) | 23,043 requests, **0 failures**, **p95 of 24 ms** (target: < 500 ms) |
| **Security scenario** (legitimate requests mixed with abuse) | Out of 114 requests, the **74 invalid ones were rejected by the right mechanism** (401, 403, 400, 404, 409, 429), with **zero 5xx** |
| **Brute force on login** | 10 of 20 login attempts were blocked by the rate limiter **before reaching the password hash**: login p95 dropped from 46–96 ms (argon2id) to < 5 ms |
| **Horizontal scaling** | With two API instances sharing Redis, the login limit held for the total, not per instance |

> These numbers come from a local environment (API, database, Redis and load generator on the same machine) and a read-only load profile. They validate the architecture, not production capacity.

## Tech stack

| Layer | Technology |
|---|---|
| Runtime / language | Node.js 22.12+ · TypeScript |
| Framework | NestJS |
| Database / ORM | PostgreSQL · Prisma |
| Rate limiting storage | Redis |
| Logs | pino (`nestjs-pino`) |
| Metrics / dashboards | prom-client · Prometheus · Grafana |
| Tests | Jest · Supertest · k6 |
| Local environment | Docker Compose |

## API overview

| Endpoint | Access | Notes |
|---|---|---|
| `POST /auth/register` | Public | 5 req/min per IP. The first user becomes ADMIN |
| `POST /auth/login` | Public | 5 req/min per IP. argon2id verification |
| `POST /auth/refresh` | Refresh token | Issues a new access token with the user's current role |
| `GET /users` · `PATCH /users/:id/role` · `DELETE /users/:id` | ADMIN | The last ADMIN can't be demoted or deleted (`409`) |
| `/services` (CRUD) | ADMIN | Duration in minutes is required |
| `/clients` (CRUD) | Authenticated | |
| `POST /appointments` · `PATCH /appointments/:id` | Authenticated | End time derived from the service duration. Time conflicts return `409` |
| `GET /appointments?from=&to=` | Authenticated | Agenda by period |
| `POST /appointments/:id/cancel` | Authenticated | Soft cancel, blocked less than 60 min before the appointment |
| `GET /appointments/availability?serviceId=&date=` | Authenticated | Free slots for the day |
| `GET /metrics` | Token in production | Prometheus scrape endpoint |

## Getting started

**Requirements:** Node.js 22.12+ or 24+, npm and Docker. Node 20 is not supported: it reached end of life in April 2026.

```bash
# 1. Install dependencies
npm install

# 2. Create your env file
cp .env.example .env

# 3. Start PostgreSQL, Redis, Prometheus and Grafana
docker compose up -d

# 4. Apply database migrations
npx prisma migrate dev

# 5. Run the API in watch mode
npm run start:dev
```

| Service | URL |
|---|---|
| API | http://localhost:3000 |
| Grafana | http://localhost:3001 (`admin` / `admin`) |
| Prometheus | http://localhost:9090 |

PostgreSQL runs on port `5433` (not `5432`) to avoid clashing with a local instance. Redis uses `6379`: change `REDIS_PORT` / `REDIS_URL` in `.env` if needed.

## Scripts

```bash
npm run start:dev       # run in watch mode
npm run build           # compile TypeScript
npm run start:prod      # run the production build

npm run test            # unit tests
npm run test:e2e        # e2e tests: auth guard, public routes, observability
npm run test:cov        # coverage report

npm run test:load       # k6 load test (via Docker)
npm run test:scenarios  # security and business-rule scenarios for the dashboard

npm run lint            # lint with auto-fix
npm run format          # Prettier
```

## Project structure

```
src/
  auth/            # register, login, refresh, JWT and role guards
  users/           # user management and roles (ADMIN only)
  services/        # services offered by the business
  clients/         # client records
  appointments/    # scheduling, availability, cancellation rules
  metrics/         # Prometheus metrics and /metrics endpoint
  common/          # env helpers and Redis storage for rate limiting
  prisma/          # Prisma service
prisma/            # schema and migrations
load-tests/        # k6 load test and security scenarios
observability/     # Prometheus config and provisioned Grafana dashboards
docs/decisions/    # Architecture Decision Records
test/              # e2e tests
```

## Architecture decisions

Each decision is documented with its context, the alternatives considered and the trade-offs accepted (in Portuguese):

| ADR | Decision |
|---|---|
| [0001](docs/decisions/0001-multi-tenancy-e-orm.md) | Multi-tenancy strategy and Prisma as the ORM |
| [0002](docs/decisions/0002-hash-senha-e-refresh-token.md) | argon2id for passwords and stateless refresh tokens |
| [0003](docs/decisions/0003-remocao-do-multi-tenancy.md) | Removing multi-tenancy to keep the scope on security and observability |
| [0004](docs/decisions/0004-rbac.md) | Role-based access control with the role in the JWT |
| [0005](docs/decisions/0005-dominio-de-agendamento.md) | Scheduling domain and the exclusion constraint |
| [0006](docs/decisions/0006-seguranca-de-api.md) | API security: rate limiting, Helmet, input validation, CORS |
| [0007](docs/decisions/0007-observabilidade.md) | Observability: structured logs, metrics and dashboards |

A full guide to logs, metrics and dashboards is in [OBSERVABILITY.md](OBSERVABILITY.md) (in Portuguese).

## Known trade-offs and roadmap

- Refresh tokens are stateless, so they can't be revoked individually before expiring. **Next:** stateful refresh tokens with rotation.
- A role change only takes effect when the access token is refreshed.
- Rate limiting is per IP, so users behind the same NAT share the limit. **Next:** limits per authenticated user.
- **Next:** OpenAPI/Swagger docs, distributed tracing with OpenTelemetry, and load tests with concurrent writes.

## Author

**Iasmim Oliveira**, Backend & DevOps engineer · [LinkedIn](https://www.linkedin.com/in/iasmimvieiraoliveira/)

© 2026 Iasmim Vieira de Oliveira. All rights reserved. This code is not licensed for reuse.
