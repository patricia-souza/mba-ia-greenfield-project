# CLAUDE.md

## Environment Startup Verification

**Default behavior:** starting the environment means starting **only infrastructure services** (database, mail, etc.) — **never** start the NestJS application server unless the user explicitly asks to run/serve the project (e.g., "rode o projeto", "suba o servidor", "run the app").

After starting infrastructure, always confirm the containers are up before proceeding:

```bash
docker compose ps   # all services must show status "running"
```

Then verify each infrastructure service is actually ready to accept connections — not just running:

- **PostgreSQL:** `docker compose exec db pg_isready -U streamtube` — expect `accepting connections`

Only start the NestJS dev server (`npm run start:dev`) when the user **explicitly** asks to run the application — never as part of "start the environment".

## Development Environment

This project runs inside Docker. Always use the container for development:

```bash
# Start containers
docker compose up -d

# Install dependencies (first time only)
docker compose exec nestjs-api npm install

# Run the dev server (watch mode)
docker compose exec nestjs-api npm run start:dev
```

Services:
- `nestjs-api` — NestJS API, port `3000`
- `db` — PostgreSQL 17, port `5432`, database `streamtube`, user/password `streamtube`

All verification and teardown commands run on the **host machine**:

```bash
# Verify NestJS is running (expect 200 + "Hello World!")
curl http://localhost:3000

# Verify PostgreSQL is ready (runs inside the db container)
docker compose exec db pg_isready -U streamtube

# Check container logs
docker compose logs nestjs-api
docker compose logs db

# Tear down the entire environment
docker compose down
```

## Commands

**Strict rule:** every `npm`, `npx`, `node`, `tsc`, and test command runs **inside the container**, never on the host. Running on the host causes env-var divergence (`DB_HOST` resolves to `localhost` instead of the Compose service), uses a different Node version, and produces results that do not reflect what runs in CI/prod.

### Container-only commands (always prefix with `docker compose exec nestjs-api`)

```bash
npm run start:dev                        # Dev server with hot-reload
npm run build                            # Compile to dist/
npm run start:prod                       # Run compiled build

npm test                                 # Unit tests
npm run test:watch                       # Unit tests in watch mode
npm run test:cov                         # Coverage report
npm run test:e2e                         # End-to-end tests (always with --runInBand)

npx tsc --noEmit                         # Type-check (required before declaring a task done)
npm run lint                             # ESLint with auto-fix
npm run format                           # Prettier formatting
```

### Host-only commands (Docker / connectivity probes)

```bash
docker compose ps
docker compose logs nestjs-api
docker compose exec db pg_isready -U streamtube
curl http://localhost:3000
```

### Test execution

Integration and e2e suites share a single test database. They **must** be run with `--runInBand`:

```bash
docker compose exec nestjs-api npm test -- --runInBand
docker compose exec nestjs-api npm run test:e2e   # already configured
```

Parallel execution causes FK violations, deadlocks, and cross-suite contamination because suites truncate or seed shared tables concurrently.

During active development, run only the tests related to the file being changed (`npm test -- path/to/file.spec.ts`). Before declaring a task done, run the full suite — see the global `CLAUDE.md` → "Definition of Done (Technical)".

## Long-running Processes

Commands that never exit (dev server, watch modes) must be run in background in the Bash tool — otherwise the agent blocks indefinitely waiting for the process to return.

This applies to: `start:dev`, `start:prod`, `test:watch`, and any other persistent process.

## Test Type Selection

Choose the suffix by what the test really does, not by where the code under test lives. The suffix is a contract that drives Jest config (`testRegex`, parallelism), CI steps, and reader expectations.

| Suffix                  | Purpose                                                              | DB / external I/O | Location                     |
|-------------------------|----------------------------------------------------------------------|-------------------|------------------------------|
| `*.spec.ts`             | **Unit** — pure logic, all collaborators mocked                      | Forbidden         | Next to the source file      |
| `*.integration-spec.ts` | **Integration** — exercises real DB, real repositories, real modules | Required          | Next to the source file      |
| `*.e2e-spec.ts`         | **End-to-end** — full HTTP cycle via `supertest`                     | Required          | `nestjs-project/test/`       |

A test that constructs a `TypeOrmModule.forRoot`, opens a connection, or hits the `db` service **must** be `*.integration-spec.ts`, never `*.spec.ts`. A test that boots the full Nest application and makes HTTP calls **must** be `*.e2e-spec.ts`.

Conventions for **how to write** each kind of test (mocking patterns, AAA structure, override strategies for global guards, etc.) live in `.claude/rules/nestjs-testing.md` and load when you edit a test file.

## Jest Configuration

These settings are required in `package.json` (jest config) and `test/jest-e2e.json` for the project's tests to work correctly:

- `setupFiles: ["dotenv/config"]` — without this, `.env` is not loaded inside the Jest process. `DB_HOST`, `JWT_SECRET`, etc. fall back to undefined or to the host's `localhost`, breaking container-to-container DNS.
- `testRegex: '.*\\.(spec|integration-spec)\\.ts$'` — covers both unit (`*.spec.ts`) and integration (`*.integration-spec.ts`) suffixes.

Do not add new test-file suffixes; if a new test type is needed, update the regex deliberately.

## Environment File Conventions

`.env` is parsed by both Docker Compose and `dotenv` — values containing shell-special characters (`<`, `>`, `|`, `&`, spaces) **must be quoted** or rewritten:

```dotenv
# Wrong — the unquoted angle brackets are shell redirection syntax and break parsing
MAIL_FROM=StreamTube <noreply@streamtube.local>

# Right — quote the value
MAIL_FROM="StreamTube <noreply@streamtube.local>"
```

Whenever possible, prefer storing only the bare address in `.env` and composing display names in code (e.g., in `mail.config.ts`) so the file stays shell-safe.

## Build Assets

`tsc` (and therefore `nest build`) only emits compiled `.ts` files to `dist/`. Any non-TypeScript runtime asset — Handlebars templates (`.hbs`), JSON fixtures, static config files, etc. — must be declared in `nest-cli.json` under `compilerOptions.assets` (with `watchAssets: true` for dev). Without that, the file exists in `src/` but is missing in `dist/` and runtime fails only after build.

## Architecture

NestJS with standard module structure. Source lives in `src/`, compiled output in `dist/`.

- Each domain feature gets its own module (e.g., `UsersModule`, `VideosModule`) registered in `AppModule`
- Controllers handle HTTP routing; Services hold business logic; both are scoped to their module

## Code Conventions

- **TypeScript:** `nodenext` module resolution, `ES2023` target, `strictNullChecks` on, `noImplicitAny` off
- **Decorators:** `emitDecoratorMetadata` + `experimentalDecorators` enabled — required for NestJS DI
- **Prettier:** single quotes, trailing commas everywhere
- **ESLint:** `no-explicit-any` allowed; `no-floating-promises`, `no-unsafe-argument`, `no-unsafe-member-access`, `no-unsafe-assignment`, `no-unsafe-return`, and `no-unsafe-call` are warnings; `unbound-method` is off (false-positive on the standard Jest `expect(obj.method).toHaveBeenCalledWith(...)` pattern)

## REST Conventions

This is a RESTful API. All endpoints must follow standard REST conventions — correct HTTP methods, proper status codes, plural resource nouns, and consistent URL structure. Details are enforced via rules on controller files.

## Vídeos (Upload e Processamento)

Module implementing video upload, background processing, and playback. Source: `src/videos/` (API), `src/worker/` (background processing), `src/storage/` (object storage), `src/queue/` (job queue).

### Fluxo

1. **Initiate upload** — client asks the API to start a multipart upload; the API pre-registers a `draft` video row and returns presigned S3/MinIO part URLs.
2. **Upload parts** — the client `PUT`s each part directly to the presigned URLs (does not go through the API).
3. **Complete upload** — client notifies the API with the ETags of the uploaded parts; the API completes the S3 multipart upload, marks the video `processing`, and enqueues a background job.
4. **Background processing** — `VideoProcessor` (BullMQ worker) downloads the original file, extracts metadata via `ffprobe`, generates a thumbnail via `ffmpeg`, uploads the thumbnail, and marks the video `ready` (or `failed` after exhausting retries).
5. **Playback** — clients fetch metadata via `GET /videos/:id`, then stream/download via a redirect to a presigned GET URL.

### Endpoints (`src/videos/videos.controller.ts`)

| Method & Path | Auth | Purpose |
|---|---|---|
| `POST /videos` | required | Pre-register a draft video and initiate a presigned S3 multipart upload |
| `POST /videos/:id/complete-upload` | required | Complete the multipart upload; enqueues background processing (`200`, not `201` — no resource is created by this call) |
| `GET /videos/:id` | optional | Video metadata. Public once `ready`; otherwise visible only to the owner (same-shape `404` for "not found" and "not owner" — never leaks existence) |
| `GET /videos/:id/stream` | optional | `302` redirect to a presigned GET URL for inline playback. Same authorization rule as above |
| `GET /videos/:id/download` | optional | `302` redirect to a presigned GET URL with attachment disposition. Same authorization rule as above |

Routes are flat (`/videos`, not nested under `/channels/:channelId/videos`) — the owning channel is resolved server-side from the authenticated user, per `docs/decisions/technical-decisions-phase-03-videos.md` (TD-02, TD-05, TD-06, TD-08).

"Optional auth" is implemented via the `@OptionalAuth()` decorator (`src/auth/decorators/optional-auth.decorator.ts`) plus a branch in the global `JwtAuthGuard`: the token is parsed and attached when present and valid, but the request is never rejected for a missing or invalid token on these routes.

### Entity (`src/videos/entities/video.entity.ts`)

`Video` (table `videos`) — `status` enum: `draft → processing → ready | failed`. Key fields: `channel_id` (FK), `original_key`/`thumbnail_key` (object storage keys), `duration_seconds`, `original_filename`, `mime_type`, `file_size_bytes`, `storage_upload_id` (S3 multipart upload id), `processing_error`.

### Storage (`src/storage/storage.service.ts`)

S3-compatible client (MinIO in dev, via `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner`). Single bucket, keys prefixed by video id. Methods: `createMultipartUpload`, `getPresignedPartUrls`, `completeMultipartUpload`, `getPresignedGetUrl`, `putObject`. Config in `src/config/storage.config.ts` (`MINIO_*` env vars — see `.env.example`).

### Queue (`src/queue/`)

BullMQ + Redis. Single queue `VIDEO_PROCESSING_QUEUE` (`src/queue/queue.constants.ts`), registered with `attempts: 3` and exponential backoff (1000ms base) as `defaultJobOptions` — retry is queue-native, not custom retry logic in the processor. Config in `src/config/queue.config.ts` (`REDIS_*` env vars).

### Worker (`src/worker.ts`, `src/worker/`)

Standalone process, bootstrapped separately from the API via `NestFactory.createApplicationContext(WorkerModule)` (`npm run start:worker`). Runs in its own container (`video-worker` service in `compose.yaml`, built from `Dockerfile.worker` — includes the `ffmpeg` CLI, kept out of the API image to avoid bloat). `VideoProcessor` (`src/worker/video.processor.ts`) is the `@Processor(VIDEO_PROCESSING_QUEUE)` consumer; on final-attempt failure (`@OnWorkerEvent('failed')`), it marks the video `failed` and records `processing_error`.

### Limits

`src/videos/videos.constants.ts` — `MAX_FILE_SIZE_BYTES` (10GB), `UPLOAD_PART_SIZE_BYTES` (100MB per multipart part).
