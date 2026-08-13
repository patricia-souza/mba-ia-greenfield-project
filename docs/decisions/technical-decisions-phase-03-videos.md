---
scope_type: phase
related_phases: [3]
status: decided
date: 2026-08-12
scope_description: "Backend infrastructure and processing strategy for Phase 03: background job queue, large-file upload protocol, object storage organization, video worker execution and metadata/thumbnail extraction, unique video URL scheme, streaming/download delivery, and video status lifecycle."
---

# Technical Decisions — Phase 03: Upload e Processamento de Vídeos

_Subprojects in scope:_

- `nestjs-project/` — backend that delivers video upload initiation, background processing (queue + worker), object storage integration, streaming, and download. All TDs in this document apply here.
- `next-frontend/` — Frontend deferred: the video upload/playback UI is explicitly out of scope for this phase ("a interface de vídeo não faz parte do escopo desta fase" per the phase brief). No open decision in this document.

---

## TD-01: Background Job Queue Technology

**Scope:** Backend

**Capability:** Serviço de processamento em segundo plano (filas)

**Context:** `docs/project-plan.md` and `docs/diagrams/software-arch.mermaid` both list the Message Queue container as `"TBD"` — this is the one genuinely open stack decision of the phase (object storage is already fixed to S3/MinIO). Video processing jobs are CPU-heavy, long-running (potentially minutes for large files), and must run in a separate Video Worker container per the architecture diagram. The queue must support reliable job delivery, retry/backoff for transient failures (feeds TD-07), and per-queue concurrency control so video processing doesn't starve other work.

**Options:**

### Option A: BullMQ (Redis-backed)
- Redis-backed queue library with an official NestJS integration (`@nestjs/bullmq`). Provides `@Processor()` decorators, job `attempts`/`backoff` options, concurrency limits per worker, delayed jobs, and a job-lifecycle event model.
- **Pros:** Official NestJS module — first-class DI integration matching the pattern already used for auth/mail. Mature retry/backoff primitives map directly onto TD-07's failure-handling needs. Built-in concurrency control keeps heavy video jobs from overwhelming a single worker. Large community, active maintenance, optional Bull Board dashboard for operational visibility.
- **Cons:** Introduces Redis as new infrastructure (a new Compose service) — not previously in the stack. Adds an operational dependency distinct from PostgreSQL.

### Option B: pg-boss (PostgreSQL-backed)
- Queue implemented entirely on top of PostgreSQL using `SKIP LOCKED` for safe concurrent job claiming. No additional infrastructure — reuses the existing `db` service.
- **Pros:** Zero new infrastructure — consistent with the project's prior bias against adding Redis when Postgres suffices (phase-02-auth/TD-03 chose DB-backed refresh token rotation over a cache store for the same reason). ACID guarantees, simple mental model, no second connection pool to manage.
- **Cons:** Video processing jobs are heavier and longer-running than the lightweight, high-frequency writes pg-boss was implicitly validated for in phase 02 (refresh-token rotation). Polling/locking-based dispatch is less suited to long CPU-bound jobs sharing the primary application database's connection pool and I/O. No native concurrency-per-queue controls comparable to BullMQ; retry/backoff must be hand-rolled on top of job state columns.

### Option C: RabbitMQ (dedicated broker)
- General-purpose message broker via `amqplib` or `@golevelup/nestjs-rabbitmq`. Supports complex routing (exchanges, dead-letter queues) and is language-agnostic.
- **Pros:** Industry-standard for durable, cross-service messaging. Native dead-letter-queue support for failed jobs.
- **Cons:** Heaviest operational footprint of the three — a dedicated broker service, its own admin UI/protocol, and a routing model (exchanges/bindings) that is overkill for a single Node.js producer (API) and a single Node.js consumer (worker). No official NestJS-maintained module (community wrapper only). Cross-language routing flexibility is a capability this project does not need.

**Recommendation:** **Option A (BullMQ)** — the architecture diagram already models the Message Queue as a distinct container from the Database, unlike the phase-02 refresh-token case where reusing Postgres was the deliberate simplification. Video processing jobs are long-running and CPU-heavy, exactly where BullMQ's per-queue concurrency limits and native `attempts`/`backoff` (feeding directly into TD-07) earn their keep. The official `@nestjs/bullmq` module keeps the same DI-first pattern already used for `@nestjs/jwt` and `@nestjs-modules/mailer`. Redis is a new dependency, but a narrowly-scoped one (job state only, no application data).

**Decision:** A (BullMQ)
**Libraries:** bullmq, @nestjs/bullmq

---

## TD-02: Large File Upload Strategy (up to 10GB, non-blocking)

**Scope:** Backend

**Capability:** Transversal — covers: "Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance", "Pré-cadastro automático do vídeo como rascunho ao iniciar o upload"

**Context:** The phase brief explicitly warns that routing a 10GB file through the NestJS API process is the wrong approach — it would hold a request open for the file's entire transfer, exhausting memory/connections and blocking other requests. The upload initiation must also pre-register the video as a `draft` row before the bytes are transferred, so the draft-creation contract and the upload transport are coupled.

**Options:**

### Option A: Direct-to-storage upload via presigned multipart URLs
- The API never touches file bytes. `POST /videos` creates the draft row and initiates an S3-compatible multipart upload against MinIO, returning a set of presigned part-upload URLs (or a presigned URL per requested part, generated on demand). The client (or, in this phase's backend-only scope, whatever calls the API) uploads parts directly to MinIO; a completion endpoint finalizes the multipart upload and enqueues the processing job (TD-01).
- **Pros:** Zero file bytes cross the API process — directly satisfies the "não travar o sistema" requirement. S3-compatible multipart upload (which MinIO implements) is designed for exactly this size range: parts from 5MB up to 10,000 parts, comfortably covering 10GB. Matches the phase brief's own suggested direction.
- **Cons:** Requires implementing multipart session orchestration (initiate → per-part presigned URLs → complete/abort) on the API side. A single presigned PUT alone is capped at 5GB, so multipart is mandatory, not optional, for this file size.

### Option B: Streamed pass-through via the API
- The API accepts the upload (e.g., via `busboy`/`Multer` in streaming mode) and pipes the incoming stream directly into an S3 multipart upload, without buffering the full file in memory or on local disk.
- **Pros:** Simpler client contract — a single HTTP request to the API, no separate storage-facing handshake.
- **Cons:** The request is held open on the API process for the full transfer duration regardless of memory usage, tying up a connection/worker thread for potentially very long uploads and reintroducing the blocking behavior the phase brief flags as the wrong path. Scaling the API horizontally does nothing to reduce this per-upload occupancy.

### Option C: tus resumable upload protocol
- Implements the open `tus` protocol (via `@tus/server` with an S3 store) for chunked, resumable uploads that can pause/resume across network interruptions.
- **Pros:** Best-in-class resilience for unreliable connections — genuinely valuable for a 10GB transfer. Resumability is a real advantage over both A and B.
- **Cons:** Adds a third-party server component and protocol the client must speak (not plain HTTP multipart), on top of the multipart-to-storage mechanics still needed underneath. Heavier to stand up than A for a phase whose explicit scope is backend-only (no upload UI to build the resumable client experience against yet) — the resumability payoff is best realized once a frontend can drive pause/resume, which is out of scope this phase.

**Recommendation:** **Option A (Presigned multipart, direct-to-storage)** — directly matches the phase brief's own steer ("upload direto ao storage via URL pré-assinada / multipart"), keeps the API stateless with respect to file bytes, and MinIO's S3-compatible multipart API handles the 10GB range natively. Option C's resumability is valuable but premature without a frontend to exercise it; it can be layered in later without changing the storage-side contract.

**Decision:** A (Presigned multipart, direct-to-storage)
**Libraries:** @aws-sdk/client-s3, @aws-sdk/s3-request-presigner

---

## TD-03: Object Storage Bucket & Key Organization

**Scope:** Backend

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** The object storage technology itself is fixed (S3-compatible, MinIO locally). What remains open is how buckets and object keys are organized. This is a cross-component contract: the upload-presigning code (TD-02), the worker that writes the generated thumbnail (TD-04), and the `Video` entity's stored key columns must all agree on the same key layout — drift between any two breaks playback or thumbnail resolution.

**Options:**

### Option A: Single bucket, key prefixed by video ID
- One bucket (e.g., `streamtube`) holds everything, with keys like `videos/{videoId}/original.<ext>` and `videos/{videoId}/thumbnail.jpg`.
- **Pros:** Simplest possible layout — one bucket to provision/configure in Compose and in production. The video's own UUID (already unique, per TD-05) guarantees key uniqueness with no extra coordination. Trivial to enumerate all assets for a given video.
- **Cons:** Mixes asset types under one namespace, relying entirely on key convention (not bucket boundaries) to separate raw video from thumbnails.

### Option B: Separate buckets per asset type
- Two buckets, e.g. `videos-raw` and `videos-thumbnails`, each keyed by video ID.
- **Pros:** Physical separation allows different lifecycle/retention policies per asset type in the future (e.g., different storage class for originals vs. thumbnails).
- **Cons:** Two buckets to provision and keep in sync in every environment (Compose, CI, production) for no near-term benefit — the phase has no requirement calling for differentiated retention or access policy per asset type. More moving parts than the problem currently justifies.

### Option C: Date-partitioned keys
- Keys include a date component, e.g. `videos/{yyyy}/{mm}/{videoId}/original.<ext>`.
- **Pros:** Useful for very large-scale storage analytics/lifecycle rules bucketed by upload date.
- **Cons:** Adds a dimension (upload timestamp) that must be threaded through every code path that constructs a key, for a benefit (date-based lifecycle policies) that is not a stated requirement of this phase. Pure premature optimization at current scale.

**Recommendation:** **Option A (Single bucket, ID-prefixed keys)** — the video's UUID already guarantees uniqueness (TD-05), so no additional namespacing is needed to avoid collisions. One bucket is the minimum viable setup for the Compose-based dev environment and maps cleanly to a single `MINIO_BUCKET` env var, consistent with the project's namespaced-but-minimal config style (phase-01-configuracao-base/TD-03). Splitting buckets or partitioning by date can be introduced later without touching the `Video` entity's schema, since the key format is an internal storage-service detail behind the `VideosService`/storage abstraction.

**Decision:** A (Single bucket, ID-prefixed keys)

---

## TD-04: Video Worker Architecture & Metadata/Thumbnail Extraction

**Scope:** Backend

**Capability:** Transversal — covers: "Processamento automático do vídeo após upload (extração de duração e metadados)", "Geração automática de thumbnail a partir de um frame do vídeo"

**Context:** The architecture diagram fixes the Video Worker as a separate container from the API, consuming jobs from the queue (TD-01) and updating the database and storage directly. Two dimensions must be decided together: how the worker process is structured, and how it invokes FFmpeg/ffprobe to extract duration/metadata and generate a thumbnail frame.

**Options:**

### Option A: Standalone NestJS worker (separate container, same codebase) + apt-installed FFmpeg
- A second entrypoint (`worker.ts`) bootstraps a NestJS application context (`NestFactory.createApplicationContext`) reusing the same `VideosModule`, TypeORM connection config, and BullMQ setup as the API, built from the same `nestjs-project/` codebase but run via a distinct Compose service/Dockerfile `CMD`. Uses `fluent-ffmpeg` as an ergonomic wrapper over `ffmpeg`/`ffprobe` binaries installed via `apt-get` in the worker's Docker image.
- **Pros:** Reuses NestJS DI, the `Video` entity, TypeORM repositories, and config namespaces without duplication — one `@Processor()` class injects the same services the API uses. `fluent-ffmpeg` gives promise-friendly `.ffprobe()` for metadata and `.screenshots()` for thumbnail extraction instead of manual CLI parsing. `apt-get install ffmpeg` in the worker's Dockerfile is a single well-known layer, and ffmpeg/ffprobe ship together, avoiding binary/platform mismatches.
- **Cons:** Two Docker build targets (API, worker) from the same source tree — needs a shared base stage or a second `Dockerfile.worker` to avoid duplicating install steps. FFmpeg via `apt` ties the binary version to the base image's package repository rather than an explicit npm-pinned version.

### Option B: Standalone NestJS worker + npm-bundled FFmpeg binaries
- Same worker architecture as Option A, but uses `ffmpeg-static`/`ffprobe-static` npm packages (prebuilt binaries bundled as dependencies) instead of installing FFmpeg via the OS package manager.
- **Pros:** FFmpeg version is pinned in `package.json` like any other dependency — reproducible across environments without depending on the base image's `apt` repository state.
- **Cons:** Adds ~80MB+ of prebuilt binaries to the worker's `node_modules`/image layer. Static binaries are architecture-specific; multi-arch builds (e.g., a future ARM deployment target) need the package to ship a matching binary, an extra compatibility surface that `apt-get install ffmpeg` (resolved by the base image's own arch) does not have.

### Option C: Plain Node.js worker script (no NestJS DI) + raw child_process spawn
- A minimal Node.js script, independent of the NestJS module system, connects directly to the queue and database, and shells out to `ffmpeg`/`ffprobe` via `child_process.spawn`, parsing stdout/stderr manually.
- **Pros:** Smallest possible runtime footprint — no Nest bootstrap overhead.
- **Cons:** Duplicates DB connection, config loading, and entity mapping outside of TypeORM's NestJS integration — diverges from every other part of the codebase, which is built around NestJS modules end to end. Manual stdout/stderr parsing for `ffprobe` output is exactly what `fluent-ffmpeg` already solves reliably.

**Recommendation:** **Option A (Standalone NestJS worker + apt-installed FFmpeg via fluent-ffmpeg)** — keeps the worker inside the same NestJS/TypeORM conventions as the rest of the project (matching "Continuidade, não retrabalho" from the phase brief), and `apt-get install ffmpeg` is the standard, well-trodden approach for Docker-based Node video processing — one Dockerfile layer, no architecture-specific binary package to keep in sync.

**Decision:** A (Standalone NestJS worker + apt-installed FFmpeg via fluent-ffmpeg)
**Libraries:** fluent-ffmpeg

---

## TD-05: Unique Video URL / Public Identifier Strategy

**Scope:** Backend

**Capability:** URL única por vídeo, sem conflito com outros vídeos

**Context:** Every video needs a URL that is guaranteed unique and never collides with another video's. Unlike the channel `nickname` (a user-chosen, human-readable handle established in phase 02), a video's public identifier has no vanity requirement — the phase brief only requires uniqueness, not readability.

**Options:**

### Option A: Reuse the video's UUID primary key directly as the public identifier
- Routes like `GET /videos/{id}` use the same `uuid` generated by `@PrimaryGeneratedColumn('uuid')` — the same pattern already used for `User`, `Channel`, `RefreshToken`, and `VerificationToken` in phase 02.
- **Pros:** Uniqueness is a DB-level guarantee (primary key constraint) — no collision-handling logic to write, test, or retry, unlike the channel-nickname collision-retry loop from phase 02. Zero additional columns, indexes, or generation code. Fully consistent with the ID convention already established for every other entity in the project.
- **Cons:** UUIDs are long and not human-memorable in a URL. Reveals nothing sensitive (v4 UUIDs are random, not sequential), so this is a cosmetic trade-off only.

### Option B: Separate short opaque public slug (nanoid-style)
- A dedicated `public_id` column stores a short random string (e.g., 11 characters, YouTube-style), generated at creation with a uniqueness retry loop against the column's unique index.
- **Pros:** Shorter, more shareable URLs.
- **Cons:** Reintroduces exactly the collision-retry complexity (generate → check → retry on conflict) that phase 02 needed for channel nicknames — but for an identifier with no readability requirement to justify the extra logic. Adds a column and index purely for URL aesthetics, which is out of scope for this phase (no frontend to benefit from it yet).

### Option C: Base62-encoded sequential ID
- A database sequence or auto-increment integer, encoded to a short base62 string for the public URL.
- **Pros:** Short, unique by construction (sequence guarantees no collision), no retry logic needed.
- **Cons:** Leaks creation order and approximate total video count to anyone who can compare two IDs — a minor but avoidable information leak. Requires introducing a numeric sequence alongside the UUID PK convention every other entity uses, a second identifier scheme with no clear benefit here.

**Recommendation:** **Option A (Reuse the UUID PK)** — trivially satisfies "sem conflito com outros vídeos" via the existing primary-key constraint, adds no new code, and matches the identifier convention already used by every entity since phase 01/02. The aesthetic benefit of a shorter URL (Option B) doesn't justify reintroducing collision-retry logic when this phase has no frontend to consume a prettier link.

**Decision:** A (Reuse the UUID PK)

---

## TD-06: Streaming & Download Delivery Strategy

**Scope:** Backend

**Capability:** Transversal — covers: "Reprodução via streaming (sem necessidade de download completo)", "Download do vídeo pelo usuário"

**Context:** Once a video is `ready`, clients need to (a) stream it with seek support (partial content, no full download required) and (b) download it. This is the delivery-side mirror of TD-02's upload problem: proxying large video bytes through the NestJS API reintroduces the same blocking/throughput risk the upload strategy was designed to avoid. MinIO/S3 natively supports HTTP Range requests and 206 Partial Content responses on `GetObject`, and presigned GET URLs can set `response-content-disposition` to force a download instead of inline playback.

**Options:**

### Option A: API proxies bytes (manual Range forwarding)
- `GET /videos/{id}/stream` reads the `Range` header from the incoming request, forwards it to a `GetObject` call against MinIO, and pipes the resulting stream back to the client with a matching `206 Partial Content` response.
- **Pros:** The API fully controls the response — useful if access checks need to happen per-byte-range (not a requirement here, since videos are either public or unlisted-by-link per the project plan, not access-controlled per request).
- **Cons:** Every streamed byte still flows through the API process, the same bottleneck pattern TD-02 was designed to eliminate — just on the download side instead of the upload side. Requires correctly re-implementing Range/206 semantics (partial ranges, multi-range, `Content-Range` headers) that MinIO already implements correctly.

### Option B: API redirects (302) to a presigned GET URL
- `GET /videos/{id}/stream` and `GET /videos/{id}/download` generate a short-lived presigned GET URL (the latter with `response-content-disposition=attachment`) and respond with `302 Found` + `Location`. The client's HTTP stack (including a native `<video>` tag once the frontend exists) follows the redirect and talks to MinIO directly, including for Range requests.
- **Pros:** Zero video bytes cross the API — MinIO handles Range/206 and `Content-Disposition` natively, so no custom streaming logic is needed. A plain `302` is transparently followed by browsers, `curl`, and video players without any special client-side handling. Symmetric with TD-02's "API never touches bytes" approach.
- **Cons:** The presigned URL's expiry window must be long enough to cover a full viewing session (or the client must re-request it), a small parameter to tune but not a structural problem.

### Option C: API returns the presigned URL in a JSON body (no redirect)
- Same presigning as Option B, but the URL is returned as a field in a JSON response instead of a `302`, for the caller to use directly as a media `src`.
- **Pros:** Avoids redirect semantics entirely — some HTTP clients/tools handle explicit URLs more predictably than following redirects.
- **Cons:** Without a frontend in scope this phase to consume the JSON and set it as a player `src`, this option has no concrete consumer to validate against yet, while `302` (Option B) works transparently with any HTTP client, including a bare `curl -L` or browser navigation, right away.

**Recommendation:** **Option B (302 redirect to presigned GET URL)** — mirrors TD-02's direct-to-storage principle on the way out, delegates Range/206 handling to MinIO (which already implements it correctly), and works out of the box with standard HTTP clients without requiring a frontend to unwrap a JSON payload first.

**Decision:** B (302 redirect to presigned GET URL)

---

## TD-07: Video Status Lifecycle & Processing Failure Handling

**Scope:** Backend

**Capability:** Transversal — covers: "Pré-cadastro automático do vídeo como rascunho ao iniciar o upload", "Processamento automático do vídeo após upload (extração de duração e metadados)"

**Context:** The phase brief already names the state sequence: rascunho (draft) → processando (processing) → pronto (ready) | erro (failed). What's open is what happens when processing fails — the worker's FFmpeg extraction/thumbnail step, or the storage write, can fail transiently (e.g., a momentary MinIO hiccup) or permanently (e.g., a corrupt upload). This decision depends on TD-01's queue choice, since BullMQ (if chosen) provides retry primitives natively.

**Options:**

### Option A: No automatic retry
- The first processing failure immediately sets `status = failed`. Recovery requires the user to re-upload (creating a new video) or an explicit manual re-trigger endpoint.
- **Pros:** Simplest possible failure path — one code branch, no retry bookkeeping.
- **Cons:** Transient failures (a momentary storage or network blip) are treated identically to permanent ones (a corrupt file), forcing users to re-upload large files for problems that would have resolved on their own a few seconds later.

### Option B: Queue-native automatic retry (BullMQ `attempts` + exponential `backoff`)
- The processing job is enqueued with `attempts: 3` and an exponential `backoff` strategy. The video stays in `processing` across retries; only after all attempts are exhausted does the worker set `status = failed`.
- **Pros:** Self-heals transient failures with zero extra application code — this is a job-option, not a hand-rolled state machine, directly leveraging TD-01's chosen queue. Keeps `draft`/`processing`/`ready`/`failed` exactly as the phase brief specifies, with retries invisible at the status-column level.
- **Cons:** Requires TD-01 to resolve to a queue with native retry/backoff support (BullMQ has it built-in; pg-boss and RabbitMQ would need it hand-rolled instead).

### Option C: Manual retry endpoint only, no automatic backoff
- A failure immediately sets `status = failed`, but a dedicated `POST /videos/{id}/retry` endpoint lets the user (or the frontend, in a later phase) explicitly re-enqueue the same video for processing.
- **Pros:** Explicit control — no silent background retries the user isn't aware of.
- **Cons:** Every transient failure requires user awareness and action, even ones that would have self-resolved automatically. Duplicates a chunk of the retry state-tracking that a queue's native `attempts` mechanism already provides for free.

**Recommendation:** **Option B (Queue-native automatic retry)** — assuming TD-01 resolves to BullMQ, `attempts`/`backoff` are job-configuration, not custom code, and directly absorb transient failures without user-visible churn. If TD-01 resolves differently, this TD should be revisited, since B's low-cost justification depends on the queue's native support.

**Decision:** B (Queue-native automatic retry)

---

## TD-08: Video Access Authorization Strategy

**Scope:** Backend

**Capability:** Transversal — covers: "Reprodução via streaming (sem necessidade de download completo)", "Download do vídeo pelo usuário"

**Context:** `plan-validate` (MD-1) flagged this gap: TD-06 decided *how* streaming/download are delivered (redirect to a presigned URL) but not *who* may request that redirect. Two sub-questions are bundled here because they share the same guard/service logic: (1) once a video is `ready`, is streaming/download public or does it require authentication? (2) can a non-owner (or an anonymous caller) access a video that is still `rascunho`/`processando`/`erro`? The project's own characterization in `docs/project-plan.md` §1 states "Acesso anônimo: qualquer pessoa pode assistir vídeos sem cadastro" as a core platform trait — but that trait describes the eventual viewing *page* (Phase 05), not yet this phase's raw API contract, so it does not auto-resolve the question; it does, however, weigh as context. Upload initiation itself (who may create a draft) is NOT part of this TD — it is already resolved by the existing global JWT guard + `@CurrentUser()` pattern from `phase-02-auth` (the caller's authenticated channel owns the video), the same convention used for every other authenticated mutation in the project; no new decision is needed there.

**Options:**

### Option A: Public for `ready` videos, owner-only for non-`ready` states (404 on denial)
- `GET /videos/{id}/stream` and `GET /videos/{id}/download` are `@Public()` routes. The service layer checks the video's `status`: if `ready`, serve the redirect to anyone (authenticated or not). If not `ready` (`rascunho`/`processando`/`erro`), only the authenticated owner (matched via `@CurrentUser()` → channel → video FK) may access it; everyone else gets `404 NOT_FOUND` (not `403`) so the video's existence isn't revealed to non-owners.
- **Pros:** Matches the project's anonymous-viewing pillar for the common case (a `ready` video) without waiting for Phase 05's UI to exist — the API contract is ready when the frontend needs it. `404`-on-denial mirrors the existing project pattern of not leaking existence (phase-02-auth's `INVALID_CREDENTIALS` same-error and silent-on-unknown-email in forgot-password). Owner can always preview their own in-flight upload (useful for a future "my videos" management UI in Phase 04).
- **Cons:** Every stream/download request pays one extra DB read (fetch video + compare owner) even for the public `ready` case, versus a route that skips the check entirely for `ready` videos.

### Option B: Authenticated-only for this phase (no anonymous access yet)
- All video endpoints (including stream/download) require a valid JWT — no `@Public()`. Anonymous access is deferred entirely to Phase 05, when the viewing page and its own authorization pass are built.
- **Pros:** Simplest implementation for Phase 03 — one guard behavior for every video route, no per-status branching.
- **Cons:** Directly contradicts the project's core "Acesso anônimo" characteristic (`project-plan.md` §1) — this isn't a phase-scoped detail, it's a platform-wide trait already committed to. Building the API auth-gated now just to reopen and loosen it in Phase 05 is rework that Option A avoids by getting the contract right the first time.

### Option C: Fully public regardless of status (no ownership check)
- `@Public()` on stream/download, no status or ownership check at all — any UUID that resolves to a video (any status) is servable.
- **Pros:** Zero authorization logic to write or test.
- **Cons:** Leaks draft/failed/still-processing videos to anyone who obtains or guesses the UUID — undermines the draft workflow's implicit privacy expectation and previews the "unlisted" visibility concept Phase 04 is expected to formalize (`docs/project-plan.md` Fase 04: "Visibilidade do vídeo: público... ou unlisted"). Building Phase 03 with zero access control now means retrofitting checks later once Phase 04's visibility model lands — strictly worse than Option A.

**Recommendation:** **Option A (Public for `ready`, owner-only + 404 for non-`ready`)** — the only option that satisfies the project's anonymous-viewing pillar without leaking in-flight or failed uploads, and it reuses the exact "don't reveal existence" pattern the project already established in phase-02-auth rather than inventing a new one. It also lays correct groundwork for Phase 04's public/unlisted visibility model instead of requiring a rewrite.

**Decision:** A (Public for `ready`, owner-only + 404 for non-`ready`)

---

## Decisions Summary

| ID | Scope | Decision | Recommendation | Choice |
|----|-------|----------|---------------|--------|
| TD-01 | Backend | Background Job Queue Technology | BullMQ (Redis-backed) | **A (BullMQ)** |
| TD-02 | Backend | Large File Upload Strategy (10GB) | Presigned multipart, direct-to-storage | **A (Presigned multipart, direct-to-storage)** |
| TD-03 | Backend | Object Storage Bucket & Key Organization | Single bucket, ID-prefixed keys | **A (Single bucket, ID-prefixed keys)** |
| TD-04 | Backend | Video Worker Architecture & Extraction | Standalone NestJS worker + apt FFmpeg + fluent-ffmpeg | **A (Standalone NestJS worker + apt-installed FFmpeg via fluent-ffmpeg)** |
| TD-05 | Backend | Unique Video URL Strategy | Reuse UUID PK | **A (Reuse the UUID PK)** |
| TD-06 | Backend | Streaming & Download Delivery | 302 redirect to presigned GET URL | **B (302 redirect to presigned GET URL)** |
| TD-07 | Backend | Video Status Lifecycle & Failure Handling | Queue-native automatic retry (BullMQ attempts/backoff) | **B (Queue-native automatic retry)** |
| TD-08 | Backend | Video Access Authorization Strategy | Public for `ready`, owner-only + 404 for non-`ready` | **A (Public for `ready`, owner-only + 404 for non-`ready`)** |
