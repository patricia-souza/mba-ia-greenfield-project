---
kind: phase
name: phase-03-videos
sources_mtime:
  docs/project-plan.md: "2026-08-07T13:50:52-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-08-12T14:45:12-03:00"
  docs/decisions/technical-decisions-openapi-docs-nestjs.md: "2026-08-07T13:50:52-03:00"
  docs/phases/phase-01-configuracao-base/context.md: "2026-08-07T13:50:52-03:00"
  docs/phases/phase-02-auth/context.md: "2026-08-07T13:50:52-03:00"
  docs/phases/phase-02-auth-frontend/context.md: "2026-08-07T13:50:52-03:00"
  .claude/skills/testing-guide-nestjs-project/SKILL.md: "2026-08-07T13:50:52-03:00"
  docs/phases/phase-03-videos/library-refs.md: "2026-08-12T14:57:53-03:00"
---

# phase-03-videos — Context

## Scope

**Phase name:** Fase 03 — Upload e Processamento de Vídeos

**Capabilities** (literal, `docs/project-plan.md`):

- Serviço de armazenamento de arquivos (vídeos e thumbnails)
- Serviço de processamento em segundo plano (filas)
- Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance
- Pré-cadastro automático do vídeo como rascunho ao iniciar o upload
- Processamento automático do vídeo após upload (extração de duração e metadados)
- Geração automática de thumbnail a partir de um frame do vídeo
- URL única por vídeo, sem conflito com outros vídeos
- Reprodução via streaming (sem necessidade de download completo)
- Download do vídeo pelo usuário

**Out of scope:** _Not specified in project-plan.md._ (Per the phase brief consumed during `/research`: the video-facing UI in `next-frontend/` is explicitly out of scope this phase — backend-only delivery: API, worker, infrastructure, and planning artifacts.)

**Deliverables:** upload de até 10GB funcional, processamento automático do vídeo, streaming funcionando, URLs únicas geradas.

**Affected subprojects:** `nestjs-project/` (all capabilities — storage, queue, worker, upload, streaming are backend concerns).

**Deferred subprojects:** `next-frontend/` — video upload/playback UI is out of scope this phase.

**Sequencing notes:** Depende de: Fase 01, Fase 02

**Neighbors (for boundary detection only):**

- **Phase 02:** Cadastro, Login e Gerenciamento de Conta (Depende de: Fase 01)
- **Phase 04:** Gerenciamento de Vídeos e Canal (Depende de: Fase 02, Fase 03)

## Decisions Index

_(from decisions-reader — one row per TD across phase-scope + ad-hoc docs tied to this phase)_

| Ref | Source | Scope | Topic | Status | Decision | Libraries |
|-----|--------|-------|-------|--------|----------|-----------|
| phase-03-videos/TD-01 | phase | Backend | Background Job Queue Technology | decided | A | bullmq, @nestjs/bullmq |
| phase-03-videos/TD-02 | phase | Backend | Large File Upload Strategy (up to 10GB, non-blocking) | decided | A | @aws-sdk/client-s3, @aws-sdk/s3-request-presigner |
| phase-03-videos/TD-03 | phase | Backend | Object Storage Bucket & Key Organization | decided | A | — |
| phase-03-videos/TD-04 | phase | Backend | Video Worker Architecture & Metadata/Thumbnail Extraction | decided | A | fluent-ffmpeg |
| phase-03-videos/TD-05 | phase | Backend | Unique Video URL / Public Identifier Strategy | decided | A | — |
| phase-03-videos/TD-06 | phase | Backend | Streaming & Download Delivery Strategy | decided | B | — |
| phase-03-videos/TD-07 | phase | Backend | Video Status Lifecycle & Processing Failure Handling | decided | B | — |
| phase-03-videos/TD-08 | phase | Backend | Video Access Authorization Strategy | decided | A | — |

_Source files:_

- phase-03-videos — `docs/decisions/technical-decisions-phase-03-videos.md` (scope_type: phase, related_phases: [3])

## Capability Coverage

| Capability (from project-plan.md) | Covered by |
|-----------------------------------|------------|
| Serviço de armazenamento de arquivos (vídeos e thumbnails) | phase-03-videos/TD-03 |
| Serviço de processamento em segundo plano (filas) | phase-03-videos/TD-01 |
| Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance | phase-03-videos/TD-02 |
| Pré-cadastro automático do vídeo como rascunho ao iniciar o upload | phase-03-videos/TD-02, phase-03-videos/TD-07 |
| Processamento automático do vídeo após upload (extração de duração e metadados) | phase-03-videos/TD-04, phase-03-videos/TD-07 |
| Geração automática de thumbnail a partir de um frame do vídeo | phase-03-videos/TD-04 |
| URL única por vídeo, sem conflito com outros vídeos | phase-03-videos/TD-05 |
| Reprodução via streaming (sem necessidade de download completo) | phase-03-videos/TD-06, phase-03-videos/TD-08 |
| Download do vídeo pelo usuário | phase-03-videos/TD-06, phase-03-videos/TD-08 |

## Decisions Detail

_(current-phase TDs only — from decisions-detail-reader)_

### phase-03-videos/TD-01

**Recommendation:** the architecture diagram already models the Message Queue as a distinct container from the Database, unlike the phase-02 refresh-token case where reusing Postgres was the deliberate simplification. Video processing jobs are long-running and CPU-heavy, exactly where BullMQ's per-queue concurrency limits and native `attempts`/`backoff` (feeding directly into TD-07) earn their keep. The official `@nestjs/bullmq` module keeps the same DI-first pattern already used for `@nestjs/jwt` and `@nestjs-modules/mailer`. Redis is a new dependency, but a narrowly-scoped one (job state only, no application data).
**Libraries:** bullmq, @nestjs/bullmq

### phase-03-videos/TD-02

**Recommendation:** directly matches the phase brief's own steer ("upload direto ao storage via URL pré-assinada / multipart"), keeps the API stateless with respect to file bytes, and MinIO's S3-compatible multipart API handles the 10GB range natively. Option C's resumability is valuable but premature without a frontend to exercise it; it can be layered in later without changing the storage-side contract.
**Libraries:** @aws-sdk/client-s3, @aws-sdk/s3-request-presigner

### phase-03-videos/TD-03

**Recommendation:** the video's UUID already guarantees uniqueness (TD-05), so no additional namespacing is needed to avoid collisions. One bucket is the minimum viable setup for the Compose-based dev environment and maps cleanly to a single `MINIO_BUCKET` env var, consistent with the project's namespaced-but-minimal config style (phase-01-configuracao-base/TD-03). Splitting buckets or partitioning by date can be introduced later without touching the `Video` entity's schema, since the key format is an internal storage-service detail behind the `VideosService`/storage abstraction.
**Libraries:** —

### phase-03-videos/TD-04

**Recommendation:** keeps the worker inside the same NestJS/TypeORM conventions as the rest of the project (matching "Continuidade, não retrabalho" from the phase brief), and `apt-get install ffmpeg` is the standard, well-trodden approach for Docker-based Node video processing — one Dockerfile layer, no architecture-specific binary package to keep in sync.
**Libraries:** fluent-ffmpeg

### phase-03-videos/TD-05

**Recommendation:** trivially satisfies "sem conflito com outros vídeos" via the existing primary-key constraint, adds no new code, and matches the identifier convention already used by every entity since phase 01/02. The aesthetic benefit of a shorter URL (Option B) doesn't justify reintroducing collision-retry logic when this phase has no frontend to consume a prettier link.
**Libraries:** —

### phase-03-videos/TD-06

**Recommendation:** mirrors TD-02's direct-to-storage principle on the way out, delegates Range/206 handling to MinIO (which already implements it correctly), and works out of the box with standard HTTP clients without requiring a frontend to unwrap a JSON payload first.
**Libraries:** —

### phase-03-videos/TD-07

**Recommendation:** assuming TD-01 resolves to BullMQ, `attempts`/`backoff` are job-configuration, not custom code, and directly absorb transient failures without user-visible churn. If TD-01 resolves differently, this TD should be revisited, since B's low-cost justification depends on the queue's native support.
**Libraries:** —

### phase-03-videos/TD-08

**Recommendation:** the only option that satisfies the project's anonymous-viewing pillar without leaking in-flight or failed uploads, and it reuses the exact "don't reveal existence" pattern the project already established in phase-02-auth rather than inventing a new one. It also lays correct groundwork for Phase 04's public/unlisted visibility model instead of requiring a rewrite.
**Libraries:** —

## Inherited Decisions Detail

_(inherited TDs from prior phases — phases-reader — and from correlator-confirmed ad-hoc docs, per user selection)_

### phase-01-configuracao-base/TD-01

**Recommendation:** Option A (@nestjs/config) — Official, core-team-maintained, guaranteed NestJS 11 compatibility. The `registerAs()` factory pattern solves the TypeORM CLI sharing problem: the factory function can be imported as a plain function by `data-source.ts` while also serving as a DI injection token inside NestJS. Building a custom module recreates solved functionality; third-party packages carry maintenance risk.
**Libraries:** `@nestjs/config@^4.x`

### phase-01-configuracao-base/TD-02

**Recommendation:** Option A (Joi) — First-class integration with `@nestjs/config` via `validationSchema`, requiring zero custom wiring. Handles string-to-number coercion natively. Using a different tool for env validation vs. request validation is reasonable — env config is validated once at startup, DTOs are validated per-request. Zod is elegant but adds a third validation paradigm to the project.
**Libraries:** `joi@^17.x`

### phase-01-configuracao-base/TD-03

**Recommendation:** Option B (Namespaced/grouped with registerAs) — The project roadmap explicitly calls for auth, email, and storage in upcoming phases. Namespaced configs provide clear file boundaries per domain, typed injection via `ConfigType<typeof databaseConfig>`, and natural scalability. The `registerAs()` factory is dual-purpose: DI token inside NestJS and plain importable function for `data-source.ts`. Initial files for Phase 01: `src/config/database.config.ts`, `src/config/app.config.ts`.
**Libraries:** —

### phase-01-configuracao-base/TD-04

**Recommendation:** Option A (Shared registerAs factory) — Natural outcome of choosing `@nestjs/config` with `registerAs`. The factory is already callable by design. `data-source.ts` imports it, calls `dotenv.config()`, then calls the factory. Zero duplication, minimal code, no extra abstraction.
**Libraries:** `dotenv` (transitive via `@nestjs/config`)

### phase-02-auth/TD-01

**Recommendation:** Argon2id — For a greenfield project in 2026, Argon2id is the OWASP-recommended choice. The native build dependency is a one-time Docker setup cost. The project has no legacy constraints favoring bcrypt. OWASP minimum: 19MiB memory, 2 iterations.
**Libraries:** `argon2@^0.41.x`

### phase-02-auth/TD-02

**Recommendation:** Option A (@nestjs/passport) — The project plan includes only email/password auth for now, but the plugin architecture costs little and future phases may add social login. Aligns with official NestJS docs, making onboarding and maintenance easier.
**Note:** Decision deliberately diverged from the Recommendation during implementation — custom guards were preferred over `@nestjs/passport` to keep the dependency surface smaller; social login is not on the near-term roadmap, so the plugin-architecture benefit did not justify the extra abstraction layer.
**Libraries:** `@nestjs/jwt@^11.0.0`

### phase-02-auth/TD-03

**Recommendation:** Option A (Refresh Token Rotation) — Provides the strongest security model with automatic theft detection. The DB write overhead is acceptable for a video platform (auth refresh is infrequent vs. video operations). PostgreSQL is already in the stack, so no new infrastructure needed. Race conditions can be mitigated with a short grace period for the old token.
**Libraries:** —

### phase-02-auth/TD-04

**Recommendation:** Option B (Random Opaque Tokens in DB) — Revocability is important: when a user requests a new password reset, previous tokens should be invalidated. The DB table is trivial to implement, and the tokens table can also serve future needs (e.g., API keys). Keeps email tokens decoupled from the JWT auth system.
**Libraries:** —

### phase-02-auth/TD-05

**Recommendation:** Option A (@nestjs-modules/mailer) — Best NestJS integration with minimal boilerplate. Supports SMTP (matching the architecture diagram), works with MailHog/Mailpit for local development without external dependencies, and scales to any SMTP provider in production. Template engine support (Handlebars) simplifies email formatting. No vendor lock-in.
**Libraries:** `@nestjs-modules/mailer@^2.x`, `handlebars@^4.x`

### phase-02-auth/TD-06

**Recommendation:** Option A (class-validator + class-transformer) — This is a backend-only project (no shared schemas with frontend), so Zod's single-source-of-truth advantage is less impactful. class-validator is the documented NestJS approach, and the project already uses decorators extensively (TypeORM entities, NestJS DI). Fewer integration surprises with NestJS 11.
**Libraries:** `class-validator@^0.14.x`, `class-transformer@^0.5.x`

### phase-02-auth/TD-07

**Recommendation:** Option A (Custom Domain Exception Filter) — Provides machine-readable error codes that the Next.js frontend can switch on, without the overhead of RFC 9457's URI-based type system. The project is single-consumer (first-party frontend), so a simple `{ statusCode, error, message }` format with domain codes balances clarity and simplicity. The custom filter cost is low — two small files.
**Libraries:** —

### phase-02-auth/TD-08

**Recommendation:** Option A (@nestjs/throttler) — Native NestJS integration is decisive: the guard system allows scoping rate limiting to `AuthModule` only via module-level `APP_GUARD`, with `@SkipThrottle()` for exemptions. The project is single-instance with no distributed requirements, so in-memory storage is sufficient. Using express-rate-limit would bypass NestJS's DI and guard lifecycle for no clear benefit.
**Libraries:** `@nestjs/throttler@^6.x`

### phase-02-auth/TD-09

**Recommendation:** Option B (Opaque) — Since DB lookup is mandatory (TD-03), JWT signature adds no security value. Opaque tokens are shorter, leak no data, and are simpler to generate.
**Note:** Decision deliberately diverged from the Recommendation — JWT was kept to reuse the access-token signing/verification infrastructure (`@nestjs/jwt`), trading token size and base64-readability for a single token format across the codebase.
**Libraries:** `@nestjs/jwt@^11.0.0`

### phase-02-auth/TD-10

**Recommendation:** Option A — The platform is a video sharing service with URL-based channel handles. A strict `[a-z0-9_]` allowlist is the simplest and most portable choice: no extra dependencies, no edge cases around hyphen positioning, and the `user_<random>` fallback provides a valid handle even for extreme email prefixes. Hyphens can always be added in a future iteration if user feedback justifies it.
**Libraries:** —

### phase-02-auth-frontend/TD-01

**Recommendation:** Three reasons. (1) Architectural fit — strict-BFF model nominates the Route Handler as the only NestJS caller; cookie-based sessions are the natural match. (2) Smaller blast radius — a ~50-LOC session helper is grep-friendly and test-friendly. (3) Compatibility with Next.js 16 / React 19 via built-in `next/headers` `cookies()`.
**Libraries:** —

### phase-02-auth-frontend/TD-02

**Recommendation:** Three reasons. (1) Defense in depth on the cookie content — `httpOnly` blocks JS, encryption blocks accidental log/proxy inspection. (2) Single cookie to manage simplifies logout. (3) Room to carry minimal user metadata (`userId`, `email`, `channelSlug`) lets RSC render authenticated chrome without a per-render `/auth/me` round-trip.
**Libraries:** iron-session

### phase-02-auth-frontend/TD-03

**Recommendation:** Single-flight refresh detail goes in the helper from day one, tested by MSW. Client-driven pattern (Option B) rejected as it doesn't replace server-side refresh. Pre-emptive timer (Option C) rejected due to multi-tab/sleep-wake failure modes.
**Libraries:** —

### phase-02-auth-frontend/TD-04

**Recommendation:** Three reasons. (1) Decoupled from TD-05 — works with Route Handlers OR Server Actions. (2) Aligned with shadcn's canonical form primitive (react-hook-form wrappers via `npx shadcn add form`). (3) Zod-first ergonomics match the rest of the FE foundation.
**Libraries:** react-hook-form, @hookform/resolvers

### phase-02-auth-frontend/TD-05

**Recommendation:** Three reasons. (1) Strict-BFF alignment — every mutation visible under `app/api/**`. (2) Test scaffold already exists for Route-Handlers-as-functions. (3) Single mutation surface — Phase 02 sets the precedent for Phases 03–07.
**Libraries:** —

### phase-02-auth-frontend/TD-06

**Recommendation:** Two reinforcing reasons. (1) No first-render flicker, no round-trip — session delivered in the same response as the page HTML. (2) No new BFF endpoint — cookie is the source of truth, RSC reads it, Provider broadcasts it.
**Libraries:** —

### phase-02-auth-frontend/TD-07

**Recommendation:** Three reasons. (1) First-paint-correct. (2) Single integration pattern across both flows (confirmation is RSC-only; reset is RSC + Client form). (3) Email-prefetch behavior solved at backend's idempotent-confirmation level.
**Libraries:** —

### openapi-docs-nestjs/TD-01

**Recommendation:** `@nestjs/swagger` (+ CLI plugin) — é a única opção que preserva as decisões já tomadas (`class-validator` em `phase-02-auth/TD-06`) sem re-platform; o CLI plugin com `classValidatorShim: true` aproveita os decoradores `class-validator` existentes para inferir schemas, mantendo o boilerplate baixo.
**Libraries:** @nestjs/swagger

### openapi-docs-nestjs/TD-02

**Recommendation:** Ambos — UI runtime + `openapi.json` exportado — o custo marginal sobre expor só em runtime é apenas um npm script (~15 linhas), e o benefício é uma fundação correta para futura integração FE (codegen offline) sem perder a UI interativa que dev/QA usam.
**Libraries:** —

### openapi-docs-nestjs/TD-03

**Recommendation:** Apenas em dev/staging via env flag — alinha com a postura defensiva já estabelecida na fase 02 (throttler) e não compromete consumidores legítimos, já que o `openapi.json` commitado cumpre o papel de spec consultável fora da UI.
**Libraries:** —

## Inherited Conventions

_(from phases-reader — flattened; sourced from all prior phases)_

- Backend config uses `@nestjs/config` with namespaced `registerAs(name, () => ({...}))` factories — one file per domain in `src/config/`. _(from phase 01)_
- Env variables are validated by a Joi schema in `src/config/env.validation.ts`, passed to `ConfigModule.forRoot({ validationSchema, validationOptions: { allowUnknown: true, abortEarly: false } })`. _(from phase 01)_
- Config is injected into modules via `ConfigType<typeof xxxConfig>` and `@Inject(xxxConfig.KEY)`; the same factory is importable as a plain function for non-DI contexts (e.g., TypeORM CLI). _(from phase 01)_
- `data-source.ts` loads `.env` via `import 'dotenv/config'` at the top, then imports `databaseConfig` and calls it as a plain function. _(from phase 01)_
- Database connection parameters (host, port, etc.) are sourced from a single `databaseConfig` factory — never duplicated between `AppModule` and `data-source.ts`. _(from phase 01)_
- `TypeOrmModule.forRootAsync` is used (not `forRoot`), with `imports: [ConfigModule]`, `inject: [databaseConfig.KEY]`, `useFactory` returning options including `autoLoadEntities: true`, `synchronize: false`. _(from phase 01)_

## Inherited Deferred Capabilities

_(from phases-reader — informational-only; plan-validate does NOT fire issues based on unaddressed entries)_

| Capability | Status | Origin phase | Rationale |
|-----------|--------|--------------|-----------|
| Telas de frontend | deferred | phase-01-configuracao-base | `next-frontend/` is not initialized in this phase; UI surfaces start in a later phase. |
| Telas de cadastro, login, confirmação de conta e recuperação de senha | deferred | phase-02-auth | `next-frontend/` is not initialized in this phase; UI surfaces start in a later phase. |
| "Confirmação de conta via e-mail com link de ativação" | deferred | phase-02-auth-frontend | deferred_to_next_phase — UI landing screen de-scoped 2026-05-14; FE confirmation flow (TD-07) picked up by a future phase. BE side unchanged in `phase-02-auth`. |
| "Logout" | deferred | phase-02-auth-frontend | deferred_to_next_phase — logout button lives inside authenticated chrome (typically Phase 04). Phase 02 still implements POST `/api/auth/logout` so the contract is ready when the chrome lands. |
| "Recuperação de senha (destination screen / set-new-password)" | deferred | phase-02-auth-frontend | deferred_to_next_phase — `/forgot-password` ships this phase; reset-password destination screen absent from Figma → link destination remains a 404 until a later phase. |
| "Telas de cadastro, login, confirmação de conta e recuperação de senha" | deferred | phase-02-auth-frontend | a tela de confirmação da conta será adiada — umbrella bullet deferred to the phase that lands the missing screens. |

## Non-UI / Deferred Capabilities

_None._

## Testing Requirements

_(from testing-guide-nestjs-project skill § 3 Feature Implementation Checklist)_

### nestjs-project

| Artifact created | Required tests | Guide |
|---|---|---|
| Entity (`*.entity.ts`) | Integration: constraints, defaults, `select: false` | `artifacts/entities.md` |
| Service with branching + DB | Unit: branch logic (mock repo) + Integration: DB contract | `artifacts/services.md` |
| Service with DB only (no branching) | Integration: DB contract | `artifacts/services.md` |
| Service with configured lib (JWT, cache, queue client) | Unit: real lib with test config | `artifacts/services.md` |
| Service with side-effect dep (email, storage) | Integration: real capture service (Mailpit) or local adapter — object storage and queue interactions fall under this row; use real MinIO/queue in tests, not mocks | `artifacts/services.md` |
| Module with configured imports | Unit: compilation test | `artifacts/modules.md` |
| Controller | E2E only — do NOT write unit tests | `artifacts/controllers.md` |
| DTO | E2E: one validation wiring test per endpoint | `artifacts/dtos.md` |
| Guard (delegates to service for business logic) | E2E + Unit if complex internal logic | `artifacts/guards.md` |
| Guard (simple, delegates to Passport) | E2E only | `artifacts/guards.md` |
| Strategy (Passport) | E2E via guard | `artifacts/strategies.md` |
| Pipe (custom transformation/validation) | Unit | `artifacts/pipes.md` |
| Interceptor (response transform, logging) | Unit and/or E2E | `artifacts/interceptors.md` |
| Exception Filter | Unit + E2E | `artifacts/filters.md` |
| Middleware | E2E | `artifacts/middleware.md` |

**Note for this phase:** the guide's artifact table does not yet have a dedicated row for **queue processors/workers** (BullMQ `@Processor()` classes) — this is a new artifact type for the project (see the guide's `artifacts/future-types.md` for anticipated-type guidance during `/implement`). Apply the same boundary principle as services with side-effect deps: test job-processing logic against a **real** queue/Redis instance and a **real** MinIO bucket in integration tests (per CLAUDE.md's "Testes: sufixos `*.integration-spec.ts`... não mocke o que dá para testar de verdade com a infra do Compose" and the phase brief's explicit instruction not to mock what the Compose infra can exercise for real), not mocked queue clients.

### next-frontend

_Deferred subproject — no testing requirements this phase (video UI is out of scope for Phase 03)._
