# phase-03-videos — Progress

**Status:** completed
**SIs:** 10/10 completed

## Final Verification

The SI-03.10 "test-runner near-miss" note above turned out to be the first sign of a broader issue: running the full suite for real (not per-SI in isolation) surfaced several genuine cross-suite bugs that per-SI runs couldn't catch, since they only manifest when the shared dev DB and the shared BullMQ queue are exercised by everything at once. All were found and fixed:

- **`cleanAllTables()`** (`src/test/create-test-data-source.ts`, shared by ~10 pre-existing auth/user/channel test files) didn't know about the new `videos` table — any test wiping `channels`/`users` failed on the FK once `videos` rows existed. Added `DELETE FROM "videos"` first.
- **`src/database/migrations.integration-spec.ts`** (pre-existing) dropped `users`/`channels`/`refresh_tokens`/`verification_tokens` but not `videos`, and never dropped enum types at all — leaving orphaned FK-violating rows and colliding enum types for every suite that ran after it. Made it fully aware of the `videos` table + `CreateVideos` migration, and added explicit `DROP TYPE` cleanup (sequential, not `Promise.all` — concurrent DDL on interdependent objects deadlocked in Postgres).
- **`src/config/env.validation.integration-spec.ts`** (pre-existing) didn't include the now-required `MINIO_*` keys in its base test fixture — added them.
- **`src/queue/queue.module.spec.ts`** (SI-03.4) added a job with an `undefined`-shaped payload to the *real* `video-processing` queue name; the live `video-worker` service (added in SI-03.9) picked it up before the test could remove it, racing on the lock. Changed the payload to a well-shaped-but-nonexistent `videoId` and dropped the unnecessary `.remove()` call.
- **`package.json`'s `test:e2e` script** was missing `--runInBand` (pre-existing gap — `nestjs-project/CLAUDE.md` documents E2E tests as always requiring it, but the script itself didn't enforce it). Without it, Jest parallelized the 4 E2E files across workers against the same shared DB, causing spurious FK-violation and auth-flow failures. Fixed the script to match the documented convention.
- Also independently confirmed (twice) that the DB was left fully consistent after a subagent's mid-run self-repair during SI-03.10 — no corruption carried forward.

**Final results (all green):**

| Check | Result |
|---|---|
| `npx tsc --noEmit` | exit 0, no errors |
| `npm run build` | exit 0, no errors |
| Full unit+integration suite (`nestjs-api`, `npm test -- --runInBand`) | 170/170 passing (`video.processor.integration-spec.ts`'s 2 tests correctly need `video-worker`'s ffmpeg — see next row) |
| `video.processor.integration-spec.ts` (`video-worker`, real ffmpeg + real queue) | 2/2 passing |
| Full E2E suite (`nestjs-api`, `npm run test:e2e`, now properly serialized) | 67/67 passing |
| `docker compose ps` | all 6 services up and healthy |

Combined: **239/239 tests passing** across both containers. DB reset to a clean, fully-migrated state as the final action.

### SI-03.1 — Infra: Dependencies, Config Namespaces (Storage + Queue) e Docker Compose
- **Status:** completed
- **Tests:** no tests (infra)
- **Observations:**
  - `.env.example`'s `MAIL_FROM` line had pre-existing unquoted `<...>` shell-special chars that broke Docker Compose's `.env` parsing entirely (blocked `docker compose exec`/`up`); fixed only in the local gitignored `.env` (proper quoting per this project's own CLAUDE.md convention), left `.env.example` untouched since it's an unrelated pre-existing bug outside this phase's scope — flagging for the user to decide whether to fix the committed template.
  - No local `.env` existed at all before this session (only the gitignored `.env.example` template); created it by copying the template, since tests/dev require it (`dotenv/config` in Jest setup).
  - `REDIS_HOST` was written as `Joi.string().default('localhost')` (mirrors the established `DB_HOST` pattern in this file) rather than `.required()` as literally worded in the plan's SI-03.1 AC #2 — kept consistent with the existing config convention; `MINIO_BUCKET` (the AC's other half) is `.required()` as specified.

### SI-03.2 — Video Entity e Migration
- **Status:** completed
- **Tests:** 2 passing
- **Observations:**
  - **Correction (see SI-03.6 observations):** this entry originally claimed the project's integration-test suffix was `*.integration.spec.ts` (dot) — that was wrong, sourced from a stale example in the `testing-guide-nestjs-project` skill. The actual project convention, confirmed by `nestjs-project/CLAUDE.md`, the auto-loaded `.claude/rules/nestjs-testing.md`, `package.json`'s `test:integration` script regex, and every pre-existing integration test file in the repo, is `*.integration-spec.ts` (hyphen) — which happens to match the plan's original wording verbatim. File renamed back to `video.entity.integration-spec.ts` at SI-03.6 time.
  - `file_size_bytes` (bigint column) is typed `string` on the entity — TypeORM/node-postgres return bigint columns as JS strings by default to avoid precision loss; this is standard, not a workaround.

### SI-03.3 — Storage Module (cliente S3 + presigned URLs)
- **Status:** completed
- **Tests:** 3 passing
- **Observations:**
  - Reclassified the plan's Tests entry from "Unit: real lib com config de teste" to Integration against real MinIO — `StorageService` wraps an I/O side-effect dependency (object storage), matching the testing guide's "Service with side-effect dep (email, storage) → Integration: real capture service" row, not the "Service with configured lib (JWT, cache)" row the plan cited. File written as `storage.service.integration-spec.ts` (hyphenated — see the naming correction in SI-03.6 observations; renamed from an initial dot-form mistake).
  - Found and fixed a circular import: `storage.service.ts` originally imported the `S3_CLIENT` DI token from `storage.module.ts`, which imports `storage.service.ts` — caused `S3_CLIENT` to be `undefined` at decorator evaluation time (NestJS couldn't resolve the constructor's first param). Extracted the token into a new `storage.constants.ts` file that both import from, breaking the cycle. This is a plain bug fix, not a scope/design change.
  - Added a `putObject` method beyond the plan's literal 4-method list (`createMultipartUpload`, `getPresignedPartUrls`, `completeMultipartUpload`, `getPresignedGetUrl`) — needed by SI-03.10's thumbnail upload step, which lives in this same module by construction. Did NOT add `abortMultipartUpload` since no planned SI calls for it.

### SI-03.4 — Queue Module (registro BullMQ + retry/backoff padrão)
- **Status:** completed
- **Tests:** 2 passing
- **Observations:**
  - `bullmq` needs `ioredis` at runtime for its Redis client but doesn't install it transitively (module compiled fine, but adding a job to the queue failed with "BullMQ could not load the optional 'ioredis' package" until installed explicitly). Not caught in SI-03.1 since the module-compile-only smoke check there didn't exercise an actual Redis connection. Installed `ioredis` directly.
  - Used `BullModule.forRootAsync` (config-injected) rather than the plain `forRoot` shown in `library-refs.md`'s snippet, to match this project's established async-config pattern (`TypeOrmModule.forRootAsync`, `JwtModule.registerAsync`) instead of a hardcoded host/port.

### SI-03.5 — Endpoint POST /videos (iniciar upload multipart)
- **Status:** completed
- **Tests:** 8 passing (3 unit + 1 integration + 4 E2E)
- **Observations:**
  - Added `ChannelsService.findByUserId()` — JWT payload only carries `sub`/`email`, no `channelId`, so resolving the caller's owning channel requires a DB lookup; extended the existing service rather than reaching into `Channel`'s repository directly from `VideosService` (keeps repository access inside its owning domain module).
  - Added `FileTooLargeException`, `VideoNotFoundException`, `UploadAlreadyCompletedException` to the shared `common/exceptions/domain.exception.ts` in one batch (all three needed across SI-03.5/03.6/03.7/03.8) instead of one at a time per SI.
  - Chose `UPLOAD_PART_SIZE_BYTES = 100MB` per multipart part — not specified by any TD/AC; a deliberate default keeping part count ≤100 for the 10GB cap (well under S3's 10,000-part ceiling). Documented in `videos.constants.ts`.
  - E2E file `test/videos.e2e-spec.ts` is shared across SI-03.5–03.8 (one `describe('videos')` block per the project's single-file-per-resource convention, matching the existing `test/auth.e2e-spec.ts`/`test/videos.e2e-spec.ts` naming already anticipated in the testing guide). This SI authored only Group 1 (its own 4 scenarios); SI-03.6/03.7/03.8 will each append their own group into the same file/describe block when implemented.

### SI-03.6 — Endpoint POST /videos/:id/complete-upload
- **Status:** completed
- **Tests:** 18 passing (7 unit + 4 integration + 1 entity-integration re-run + 8 E2E across the touched files, net-new for this SI: 3 unit + 2 integration + 4 E2E)
- **Observations:**
  - **Naming convention correction (retracts SI-03.2 and SI-03.3 observations):** discovered mid-SI that the project's actual integration-test suffix is `*.integration-spec.ts` (hyphen) — confirmed by `nestjs-project/CLAUDE.md`'s own table, the auto-loaded `.claude/rules/nestjs-testing.md`, `package.json`'s dedicated `test:integration` script (`--testRegex="\.integration-spec\.ts$"`), and every pre-existing integration test file in the repo. My earlier "correction" to dot-form (`*.integration.spec.ts`, sourced from a stale example in the `testing-guide-nestjs-project` skill) was wrong. Renamed all 3 affected files back to hyphen-form: `video.entity.integration-spec.ts`, `storage.service.integration-spec.ts`, `videos.service.integration-spec.ts`.
  - Found and fixed two real bugs surfaced by the new tests: (1) `POST /videos/:id/complete-upload` returned `201` instead of the API-Contract-specified `200` — NestJS `@Post()` defaults to 201; added `@HttpCode(200)`. (2) Integration test `beforeEach` cleanup only deleted `videos`/`channels`/`users`, missing `verification_tokens`/`refresh_tokens` — passed in isolation but failed against the shared dev DB once other suites' leftover rows existed (FK violation on `users` delete). Fixed cleanup order in both `videos.service.integration-spec.ts` and (proactively, same latent bug) `video.entity.integration-spec.ts`.
  - Reused the `QueueModule` (re-exports `BullModule`, including its `video-processing` queue provider) by importing it into `VideosModule`, rather than duplicating a `BullModule.registerQueue()` call — confirmed this re-export pattern works (mirrors how `ChannelsModule`/`UsersModule` re-export `TypeOrmModule`).

### SI-03.7 — Endpoint GET /videos/:id (status/metadata + autorização)
- **Status:** completed
- **Tests:** 36 passing (net-new for this SI: 5 unit + 3 integration + 4 E2E + 3 guard-unit; remainder are the re-run files from prior SIs)
- **Observations:**
  - Extended shared auth infra: `JwtAuthGuard` (`src/auth/guards/jwt-auth.guard.ts`) had no "optional auth" mode — routes were either fully public (`@Public()`, never reads the token) or fully required. TD-08's "public when ready, owner-check when authenticated" needs a third mode: try to parse the token if present, but never 401 on missing/invalid. Added an `@OptionalAuth()` decorator (mirrors `@Public()`'s `SetMetadata` pattern) and a branch in the guard. This is shared infrastructure reused by SI-03.8's stream/download endpoints too. Added guard unit tests for the new branch (no-header, invalid-token, valid-token cases).
  - **Compliance gap retrofitted:** discovered mid-SI that `.claude/rules/nestjs-controllers.md` mandates full `@nestjs/swagger` documentation (`@ApiTags`, `@ApiOperation`, one `@ApiResponse` per status, `@ApiBearerAuth` on protected routes) on every controller — a project-wide rule I'd missed on SI-03.5/03.6's endpoints. Retrofitted OpenAPI decorators onto `create` and `completeUpload` in the same pass as adding `findOne`, mirroring `auth.controller.ts` (the rule's own canonical example). Pure additive documentation, no behavior change; full test suite re-passed.
  - **Noted, not acted on:** the same rule file's REST-compliance section shows `@Controller('channels/:channelId/videos')` as an example of nesting sub-resources. This phase's API Contracts (already reviewed and built across SI-03.5/03.6) use flat `/videos` routes instead, since ownership is derived from the JWT rather than the URL. Restructuring now would break 3 already-completed, tested SIs over a documentation-example convention, not an explicit TD — flagging for the user rather than acting unilaterally.

### SI-03.8 — Endpoints GET /videos/:id/stream e GET /videos/:id/download
- **Status:** completed
- **Tests:** 15 passing (full shared `test/videos.e2e-spec.ts`, all 4 groups; net-new for this SI: 3 E2E)
- **Observations:**
  - Factored `findOneForViewer`'s fetch+authorization logic (SI-03.7) into a private `getViewableVideo()` helper, reused by the new `getRedirectUrl()` — avoids duplicating the "same 404 in both denial branches" ownership check across three call sites (`findOneForViewer`, `stream`, `download`).
  - Used `@Res()` directly (bypassing Nest's default response handling) to call `res.redirect(302, url)`; confirmed NestJS's global exception filters still intercept thrown domain exceptions before `res.redirect()` runs — `@Res()` only opts out of auto-serializing a returned value, not out of the exception-handling zone.
  - Added `@ApiBearerAuth('access-token')` to `GET /videos/:id` (SI-03.7, retrofitted) and the two new endpoints — the controller-rules doc frames Bearer auth as binary (`@Public()` vs protected), but doesn't anticipate the optional-auth case; judgment call to document it as available-but-optional since providing a token unlocks owner-only visibility.

### SI-03.9 — Video Worker Bootstrap (app standalone + module wiring)
- **Status:** completed
- **Tests:** no tests (infra) — verified manually: `docker compose ps` shows `video-worker` up; 3 live `ioredis` connections confirmed via `redis-cli client list`; `ffmpeg -version` exits 0 inside the container
- **Observations:**
  - Hit and fixed two real bugs standing up `WorkerModule`'s standalone TypeORM connection: (1) registering only `TypeOrmModule.forFeature([Video])` with `autoLoadEntities: true` failed with "Entity metadata for Video#channel was not found" — relations need every entity in the chain registered somewhere in the module graph, not just the one being queried directly. (2) Tried switching to an explicit `entities: ['src/**/*.entity.ts']` glob (mirroring `data-source.ts`) to sidestep chasing the relation graph by hand, but that fails at runtime under `nest start --entryFile worker` — TypeORM's dynamic glob-`require()` of `.ts` files isn't routed through a TS-aware loader here (unlike `data-source.ts`, which only ever runs via the `typeorm-ts-node-commonjs` CLI wrapper) and hits Node's native experimental type-stripping, which can't handle real TypeScript syntax like `enum`. Final fix: explicit entity class imports (`Video`, `Channel`, `User` — the full relation closure) with `autoLoadEntities: true`, no glob.
  - Created `Dockerfile.worker` (separate from `Dockerfile.dev`) so `ffmpeg` is only installed in the worker's image, not bloating the API image that never uses it.
  - Unlike `nestjs-api` (which stays idle per `nestjs-project/CLAUDE.md`'s "never start the app server unless asked"), `video-worker` runs its process directly via the compose `command:` override — it has no HTTP surface to guard against accidental exposure, and SI-03.9's own ACs require it actually running and connected, not idle.
  - Added `start:worker` (`nest start --watch --entryFile worker`, mirroring `start:dev`'s pattern for the second entry point) and `start:worker:prod` to `package.json`.

### SI-03.10 — Video Processor (extração de metadados + thumbnail + transição de status)
- **Status:** completed
- **Tests:** 2 passing (real queue, real MinIO, real ffmpeg processing end-to-end)
- **Observations:**
  - **Mid-implementation environment disruption:** all Docker containers (not just stopped — fully absent from `docker ps -a`) vanished between finishing SI-03.9 and starting this SI, outside anything this session did (no `down`/`rm` was ever run). Recovered via `docker compose up -d --build` for all services + `npm run migration:run` to reapply the (volume-less, ephemeral) Postgres schema; `node_modules` survived since it lives on the bind-mounted host directory, not container-internal storage. Flagging in case this recurs — it's an infra/sandbox event, not an app bug.
  - Test strategy: rather than bootstrapping a second, redundant `VideoProcessor`/`WorkerHost` instance inside the Jest test process, the integration test enqueues jobs onto the real `video-processing` queue and polls the DB for the outcome — relying on the **already-running `video-worker` docker-compose service** (SI-03.9's long-running process) to actually consume and process them. This is a deliberate "exercise the real deployed worker" strategy, not an oversight.
  - This test file requires the real `ffmpeg` CLI (to synthesize a tiny test video via `ffmpeg -f lavfi -i testsrc=...`) and must run inside the `video-worker` container, not `nestjs-api` (which has no ffmpeg installed) — documented in a file-level comment.
  - **Retry-exhaustion detection:** used `@OnWorkerEvent('failed')` (checking `job.attemptsMade >= job.opts.attempts`) rather than a try/catch inside `process()`, since BullMQ's own retry/backoff (TD-07) re-invokes `process()` fresh on each attempt — only the worker-level "failed" event fires exactly once after the *last* attempt, which is the correct point to write `status: 'failed'` to the DB.
  - **Test-runner near-miss (verified, not just trusted):** the subagent that ran this test initially used a Jest 30 CLI flag that no longer scopes by positional filename (needed `--testPathPatterns`, not a bare path), which ran the *entire* integration suite against the shared dev DB and crashed a migration test mid-run (orphaned enum type, two tables dropped, `migrations` ledger left inconsistent). The subagent self-repaired by replaying the missing migration DDL and re-recording it. I independently re-verified afterward: `migrations` table has exactly the 3 expected rows, all 6 tables present, `npm run migration:run` reports "No migrations are pending". State is sound, but flagging since a subagent took recovery action on shared DB state without my direct supervision — final verification (full suite) will be the definitive check.
