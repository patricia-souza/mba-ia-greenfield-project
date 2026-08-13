---
kind: phase
name: phase-03-videos
test_specs_aware: true
sources_mtime:
  docs/phases/phase-03-videos/context.md: "2026-08-12T14:58:07-03:00"
  docs/phases/phase-03-videos/library-refs.md: "2026-08-12T14:57:53-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-08-12T14:45:12-03:00"
---

# Fase 03 — Upload e Processamento de Vídeos

## Objective

Implementar o pipeline de upload e processamento de vídeos da Fase 03: serviço de armazenamento de arquivos (vídeos e thumbnails), fila de processamento em segundo plano, upload direto ao storage com suporte a arquivos de até 10GB sem impacto na performance, pré-cadastro automático do vídeo como rascunho ao iniciar o upload, processamento automático (extração de duração/metadados e geração de thumbnail a partir de um frame), URL única por vídeo, reprodução via streaming e download — entregando upload de até 10GB funcional, processamento automático do vídeo, streaming funcionando e URLs únicas geradas.

---

## Step Implementations

### SI-03.1 — Infra: Dependencies, Config Namespaces (Storage + Queue) e Docker Compose

**Description:** Instala as bibliotecas de storage/queue/ffmpeg e cria os namespaces de configuração e os serviços de infraestrutura (MinIO, Redis) que todo o resto da fase depende.

**Technical actions:**

1. Instalar `bullmq`, `@nestjs/bullmq`, `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`, `fluent-ffmpeg` (per `phase-03-videos/TD-01`, `TD-02`, `TD-04`)
2. Criar `src/config/storage.config.ts` — `registerAs('storage', () => ({...}))` com `MINIO_ENDPOINT`, `MINIO_BUCKET`, `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY` (per `phase-03-videos/TD-03`, seguindo o padrão `registerAs` de `phase-01-configuracao-base/TD-03`)
3. Criar `src/config/queue.config.ts` — `registerAs('queue', () => ({...}))` com `REDIS_HOST`, `REDIS_PORT` (per `phase-03-videos/TD-01`)
4. Atualizar `src/config/env.validation.ts` — adicionar chaves Joi para as novas variáveis de storage e queue (per `phase-01-configuracao-base/TD-02`)
5. Adicionar serviços `minio` e `redis` ao `docker-compose.yaml` (per `phase-03-videos/TD-01`, `TD-03`)

**Tests:** _(empty — Infra)_

**Dependencies:** none

**Acceptance criteria:**

- `docker compose ps` mostra os serviços `minio` e `redis` com status `running`
- A aplicação falha ao iniciar caso `MINIO_BUCKET` ou `REDIS_HOST` estejam ausentes (validação Joi)
- `ConfigType<typeof storageConfig>` e `ConfigType<typeof queueConfig>` são injetáveis via `@Inject(...KEY)`

---

### SI-03.2 — Video Entity e Migration

**Description:** Cria a entidade `Video` e a migration correspondente, base para todos os endpoints e para o worker.

**Technical actions:**

1. Criar `src/videos/entities/video.entity.ts` — colunas conforme `## Technical Specifications → Data Model → Video` (per `phase-03-videos/TD-03`, `TD-05`, `TD-07`)
2. Gerar migration TypeORM para a tabela `videos` (per convenção `synchronize: false` de `phase-01-configuracao-base`)
3. Criar `src/videos/videos.module.ts` com `TypeOrmModule.forFeature([Video])`

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `Video` | Integration: constraints, defaults (`status` default `'draft'`, FK `channel_id`) | `video.entity.integration-spec.ts` |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- A migration aplica com sucesso contra o banco `streamtube` e cria a tabela `videos` com todas as colunas do Data Model
- Inserir um `Video` sem `status` explícito persiste com `status = 'draft'`
- Inserir um `Video` com `channel_id` inexistente viola a constraint de FK

---

### SI-03.3 — Storage Module (cliente S3 + presigned URLs)

**Description:** Encapsula o cliente `S3Client` e as operações de multipart upload / URLs assinadas usadas por upload, streaming e download.

**Technical actions:**

1. Criar `src/storage/storage.module.ts` — provider `S3Client` configurado via `storageConfig` (per `phase-03-videos/TD-02`, `TD-03`)
2. Criar `src/storage/storage.service.ts` — métodos `createMultipartUpload`, `getPresignedPartUrls`, `completeMultipartUpload`, `getPresignedGetUrl` (per `phase-03-videos/TD-02`, `TD-06`)
3. Registrar `StorageModule` em `AppModule`

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `StorageService` | Unit: real lib com config de teste (per testing-guide-nestjs-project — "Service with configured lib") | `storage.service.spec.ts` |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- `createMultipartUpload` retorna um `UploadId` válido para uma chave de bucket única
- `getPresignedPartUrls` retorna uma URL assinada por número de parte
- `getPresignedGetUrl` retorna uma URL assinada de leitura para uma chave existente

---

### SI-03.4 — Queue Module (registro BullMQ + retry/backoff padrão)

**Description:** Registra a fila `video-processing` com a política de retry nativa que absorve falhas transitórias de processamento.

**Technical actions:**

1. Criar `src/queue/queue.module.ts` — `BullModule.forRoot` com `connection` a partir de `queueConfig` (per `phase-03-videos/TD-01`)
2. `BullModule.registerQueue({ name: 'video-processing', defaultJobOptions: { attempts: 3, backoff: { type: 'exponential', delay: 1000 } } })` (per `phase-03-videos/TD-07`)
3. Registrar `QueueModule` em `AppModule`

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `QueueModule` | Unit: compilation test (per testing-guide-nestjs-project — "Module with configured imports") | `queue.module.spec.ts` |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- `QueueModule` compila e resolve o provider `Queue` para o nome `'video-processing'`
- Um job adicionado sem `attempts` explícito herda `attempts: 3` e `backoff` exponencial do `defaultJobOptions`

---

### SI-03.5 — Endpoint POST /videos (iniciar upload multipart)

**Route:** POST /videos
**Test Specs:** see `nestjs-project/specs/videos.plan.md`
**Authorization:** Authenticated

**Description:** Endpoint que pré-cadastra o vídeo como rascunho e inicia o upload multipart direto ao storage.

**Technical actions:**

1. Criar `CreateVideoDto` — `original_filename`, `mime_type`, `file_size_bytes` (per `## Technical Specifications → API Contracts → POST /videos`)
2. Criar `VideosController.create` — `POST /videos`, guard de autenticação (per `phase-03-videos/TD-08`)
3. Criar `VideosService.initiateUpload` — cria `Video` (`status: 'draft'`, `channel_id` do usuário autenticado), chama `StorageService.createMultipartUpload` + `getPresignedPartUrls` (per `phase-03-videos/TD-02`, `TD-03`)
4. Validar `file_size_bytes` contra o limite de 10GB, lançando `FILE_TOO_LARGE` quando excedido (per `phase-03-videos/TD-02`)

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideosService.initiateUpload` | Unit: branch logic (limite de 10GB) com repo/StorageService mockados | `videos.service.spec.ts` |
| `VideosService.initiateUpload` | Integration: DB contract (row persistido como `draft`) | `videos.service.integration-spec.ts` |

_E2E scenarios (incluindo validação de `CreateVideoDto`) são autorados externamente — ver `**Test Specs:**` acima._

**Dependencies:** SI-03.2, SI-03.3

**Acceptance criteria:**

- `POST /videos` com corpo válido retorna `201` com `id`, `status: "draft"`, `upload_id` e `parts`
- `POST /videos` com `file_size_bytes` acima de `10737418240` retorna `400` com `errorCode: "FILE_TOO_LARGE"`
- `POST /videos` sem `Authorization` retorna `401`
- `POST /videos` com corpo inválido retorna `400` com erro de validação

---

### SI-03.6 — Endpoint POST /videos/:id/complete-upload

**Route:** POST /videos/:id/complete-upload
**Test Specs:** see `nestjs-project/specs/videos.plan.md`
**Authorization:** Authenticated (owner)

**Description:** Endpoint que finaliza o upload multipart e enfileira o job de processamento em segundo plano.

**Technical actions:**

1. Criar `CompleteUploadDto` — `parts: { part_number, etag }[]` (per `## Technical Specifications → API Contracts`)
2. Criar `VideosController.completeUpload` — `POST /videos/:id/complete-upload`, guard de autenticação + checagem de ownership (per `phase-03-videos/TD-08`)
3. Criar `VideosService.completeUpload` — valida `status === 'draft'` (senão `UPLOAD_ALREADY_COMPLETED`), chama `StorageService.completeMultipartUpload`, atualiza `status: 'processing'`, limpa `storage_upload_id`
4. Enfileirar job `video.process` na fila `video-processing` com `{ videoId }` (per `phase-03-videos/TD-01`, `## Technical Specifications → Events/Messages`)

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideosService.completeUpload` | Unit: branch logic (status guard) com repo/queue mockados | `videos.service.spec.ts` |
| `VideosService.completeUpload` | Integration: DB contract + fila real (job enfileirado) | `videos.service.integration-spec.ts` |

_E2E scenarios (incluindo validação de `CompleteUploadDto`) são autorados externamente — ver `**Test Specs:**` acima._

**Dependencies:** SI-03.4, SI-03.5

**Acceptance criteria:**

- `POST /videos/:id/complete-upload` do owner com partes válidas retorna `200` com `status: "processing"`
- `POST /videos/:id/complete-upload` em vídeo já `processing`/`ready`/`failed` retorna `409` com `errorCode: "UPLOAD_ALREADY_COMPLETED"`
- `POST /videos/:id/complete-upload` de um não-owner retorna `404` com `errorCode: "VIDEO_NOT_FOUND"`
- Completar o upload enfileira um job `video.process` na fila `video-processing` contendo o `videoId`

---

### SI-03.7 — Endpoint GET /videos/:id (status/metadata + autorização)

**Route:** GET /videos/:id
**Test Specs:** see `nestjs-project/specs/videos.plan.md`
**Authorization:** Public quando `ready`; Authenticated (owner) quando não-`ready` — per `phase-03-videos/TD-08`

**Description:** Endpoint de leitura do vídeo que aplica a estratégia de autorização — público quando `ready`, owner-only (404) caso contrário.

**Technical actions:**

1. Criar `VideosController.findOne` — `GET /videos/:id`, endpoint público (guard opcional) (per `phase-03-videos/TD-08`)
2. Criar `VideosService.findOneForViewer` — busca o vídeo; se `status !== 'ready'` e o requisitante não é o owner, lança `VIDEO_NOT_FOUND` (per `phase-03-videos/TD-08`)
3. Quando `status === 'ready'`, incluir `thumbnail_url` via `StorageService.getPresignedGetUrl(thumbnail_key)` (per `phase-03-videos/TD-06`)

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideosService.findOneForViewer` | Unit: branch logic (ready vs não-ready, owner vs não-owner) com repo mockado | `videos.service.spec.ts` |
| `VideosService.findOneForViewer` | Integration: DB contract | `videos.service.integration-spec.ts` |

_E2E scenarios são autorados externamente — ver `**Test Specs:**` acima._

**Dependencies:** SI-03.2, SI-03.3

**Acceptance criteria:**

- `GET /videos/:id` de um vídeo `ready` sem autenticação retorna `200` com `thumbnail_url` preenchido
- `GET /videos/:id` de um vídeo `draft`/`processing`/`failed` sem autenticação (ou de não-owner autenticado) retorna `404` com `errorCode: "VIDEO_NOT_FOUND"`
- `GET /videos/:id` de um vídeo não-`ready` pelo owner autenticado retorna `200`
- `GET /videos/:id` para um id inexistente retorna `404` com `errorCode: "VIDEO_NOT_FOUND"`

---

### SI-03.8 — Endpoints GET /videos/:id/stream e GET /videos/:id/download

**Route:** GET /videos/:id/stream, GET /videos/:id/download
**Test Specs:** see `nestjs-project/specs/videos.plan.md`
**Authorization:** Public quando `ready`; Authenticated (owner) quando não-`ready` — per `phase-03-videos/TD-08`

**Description:** Entrega do vídeo via redirect para URL pré-assinada — reprodução via streaming e download, reaproveitando a mesma checagem de autorização de SI-03.7.

**Technical actions:**

1. Criar `VideosController.stream` — `GET /videos/:id/stream`, reutiliza a checagem de `VideosService.findOneForViewer` (per `phase-03-videos/TD-08`)
2. Criar `VideosController.download` — `GET /videos/:id/download`, mesma checagem de autorização
3. Redirecionar (`302`) para `StorageService.getPresignedGetUrl(original_key)`; em `download`, incluir `response-content-disposition=attachment` (per `phase-03-videos/TD-06`)

**Tests:** _(empty — lógica de redirect fina, delega para `findOneForViewer` (já coberto em SI-03.7); E2E scenarios são autorados externamente — ver `**Test Specs:**` acima)_

**Dependencies:** SI-03.3, SI-03.7

**Acceptance criteria:**

- `GET /videos/:id/stream` de um vídeo `ready` retorna `302` com `Location` apontando para uma URL assinada do storage
- `GET /videos/:id/download` de um vídeo `ready` retorna `302` com `Location` contendo `response-content-disposition=attachment`
- `GET /videos/:id/stream` e `GET /videos/:id/download` de um vídeo não-`ready` por não-owner retornam `404` com `errorCode: "VIDEO_NOT_FOUND"`

---

### SI-03.9 — Video Worker Bootstrap (app standalone + module wiring)

**Description:** Bootstrap do worker standalone que processa os jobs de vídeo, isolado do processo HTTP principal.

**Technical actions:**

1. Criar `src/worker.ts` — bootstrap standalone (`NestFactory.createApplicationContext`) do `WorkerModule` (per `phase-03-videos/TD-04`)
2. Criar `src/worker/worker.module.ts` — importa `ConfigModule`, `TypeOrmModule.forRootAsync` (mesma factory de `databaseConfig`), `StorageModule`, `QueueModule` (per `phase-01-configuracao-base/TD-04`, `phase-03-videos/TD-01`)
3. Adicionar serviço `video-worker` ao `docker-compose.yaml`, com `apt-get install ffmpeg` no Dockerfile correspondente (per `phase-03-videos/TD-04`)
4. Adicionar script `start:worker` ao `package.json`

**Tests:** _(empty — Infra)_

**Dependencies:** SI-03.1, SI-03.3, SI-03.4

**Acceptance criteria:**

- `docker compose ps` mostra o serviço `video-worker` com status `running`
- O processo do worker inicia sem erros e se conecta ao Redis da fila `video-processing`
- O binário `ffmpeg` está disponível dentro do container do worker (`ffmpeg -version` retorna código `0`)

---

### SI-03.10 — Video Processor (extração de metadados + thumbnail + transição de status)

**Description:** Processa cada job de vídeo: extrai duração, gera thumbnail e atualiza o status do vídeo conforme sucesso ou falha.

**Technical actions:**

1. Criar `src/worker/video.processor.ts` — `@Processor('video-processing')`, extends `WorkerHost`, implementa `process(job)` (per `phase-03-videos/TD-01`, `TD-04`)
2. No `process`, baixar o `original_key` do storage e rodar `ffmpeg.ffprobe` para extrair `duration_seconds` (per `phase-03-videos/TD-04`)
3. Gerar thumbnail via `.screenshots({ count: 1 })` e subir o resultado para `thumbnail_key` no storage (per `phase-03-videos/TD-04`)
4. Em sucesso, atualizar `Video` para `status: 'ready'`, `duration_seconds`, `thumbnail_key`; em falha após esgotar `attempts`, atualizar `status: 'failed'`, `processing_error` (per `phase-03-videos/TD-07`)

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideoProcessor` | Integration: fila real + bucket MinIO real (per testing-guide-nestjs-project — "Service with side-effect dep") | `video.processor.integration-spec.ts` |

**Dependencies:** SI-03.2, SI-03.9

**Acceptance criteria:**

- Processar um job com um arquivo de vídeo válido atualiza o `Video` para `status: 'ready'` com `duration_seconds` e `thumbnail_key` preenchidos
- Processar um job cujo arquivo de origem não existe no storage falha e, após esgotar as tentativas (`attempts`), atualiza o `Video` para `status: 'failed'` com `processing_error` preenchido

---

## Technical Specifications

### Data Model

#### Video

| Column | Type | Constraints | Notes |
|--------|------|-------------|-------|
| id | uuid | PK, generated | Reused as the public video identifier (`phase-03-videos/TD-05`) |
| channel_id | uuid | FK → channels.id, not null | Owner channel; drives the authorization strategy (`phase-03-videos/TD-08`) |
| status | enum | not null, default `'draft'`, values: `'draft'`, `'processing'`, `'ready'`, `'failed'` | Lifecycle per `phase-03-videos/TD-07` |
| original_key | varchar | not null | Object storage key of the uploaded original file (`phase-03-videos/TD-03`) |
| thumbnail_key | varchar | nullable | Object storage key of the generated thumbnail (`phase-03-videos/TD-04`); set on successful processing |
| duration_seconds | integer | nullable | Extracted by the worker (`phase-03-videos/TD-04`); set on successful processing |
| original_filename | varchar | not null | Preserved from the upload request; used to derive `original_key`'s extension |
| mime_type | varchar | not null | Captured at upload initiation |
| file_size_bytes | bigint | not null | Captured at upload initiation; validated against the 10GB cap |
| storage_upload_id | varchar | nullable | S3 multipart `UploadId` (`phase-03-videos/TD-02`); cleared once the upload completes |
| processing_error | text | nullable | Failure detail when `status = 'failed'` (`phase-03-videos/TD-07`) |
| created_at | timestamp | not null, auto-generated | `@CreateDateColumn` |
| updated_at | timestamp | not null, auto-generated | `@UpdateDateColumn` |

**Relations:** Video → Channel (many-to-one)
**Indexes:** `(channel_id)` — FK

### API Contracts

#### POST /videos (SI-03.5)

**Request headers:**
- Content-Type: application/json
- Authorization: Bearer <access_token>

**Request body:**
- original_filename: string, required
- mime_type: string, required
- file_size_bytes: integer, required — max 10737418240 (10GB, per `phase-03-videos/TD-02`)

**Response 201:**
- id: string (uuid)
- status: string (`"draft"`)
- upload_id: string — S3 multipart `UploadId` (`phase-03-videos/TD-02`)
- parts: array of `{ part_number: integer, url: string }` — one presigned PUT URL per part (`phase-03-videos/TD-02`)

**Error responses:**
- 400 FILE_TOO_LARGE: when `file_size_bytes` exceeds the 10GB cap
- 400 validation error: when the request body fails schema validation

---

#### POST /videos/:id/complete-upload (SI-03.6)

**Request headers:**
- Content-Type: application/json
- Authorization: Bearer <access_token>

**Request body:**
- parts: array of `{ part_number: integer, etag: string }`, required — one entry per uploaded part

**Response 200:**
- id: string (uuid)
- status: string (`"processing"`)

**Error responses:**
- 404 VIDEO_NOT_FOUND: when the video does not exist or the requester is not its owner
- 409 UPLOAD_ALREADY_COMPLETED: when the video is not in `draft` status
- 400 validation error: when the request body fails schema validation

---

#### GET /videos/:id (SI-03.7)

**Request headers:**
- Authorization: Bearer <access_token> — optional; required only to view a non-`ready` video (`phase-03-videos/TD-08`)

**Response 200:**
- id: string (uuid)
- status: string (`draft` | `processing` | `ready` | `failed`)
- duration_seconds: integer, nullable
- thumbnail_url: string, nullable — presigned GET URL (`phase-03-videos/TD-06`); present only when `status = 'ready'`
- created_at: string (ISO-8601)

**Error responses:**
- 404 VIDEO_NOT_FOUND: when the video does not exist, OR the video is not `ready` and the requester is not the owner (`phase-03-videos/TD-08` — same code for both, so existence is not revealed)

---

#### GET /videos/:id/stream (SI-03.8)

**Request headers:**
- Authorization: Bearer <access_token> — optional; required only when the video is not `ready` (`phase-03-videos/TD-08`)

**Response 302:** `Location` header set to a presigned GET URL for the original file (`phase-03-videos/TD-06`); no response body.

**Error responses:**
- 404 VIDEO_NOT_FOUND: same rule as GET /videos/:id

---

#### GET /videos/:id/download (SI-03.8)

**Request headers:**
- Authorization: Bearer <access_token> — optional; required only when the video is not `ready` (`phase-03-videos/TD-08`)

**Response 302:** `Location` header set to a presigned GET URL for the original file with `response-content-disposition=attachment` (`phase-03-videos/TD-06`); no response body.

**Error responses:**
- 404 VIDEO_NOT_FOUND: same rule as GET /videos/:id

---

### Authorization Matrix

| Endpoint | Public | Authenticated | Notes |
|----------|--------|----------------|-------|
| POST /videos | | ✓ | Creates a video owned by the caller's channel |
| POST /videos/:id/complete-upload | | ✓ | Owner-only; non-owners get `VIDEO_NOT_FOUND` (existence not revealed) |
| GET /videos/:id | ✓ | ✓ | Public only when `status = 'ready'`; non-owner requests for other statuses return `VIDEO_NOT_FOUND` (`phase-03-videos/TD-08`) |
| GET /videos/:id/stream | ✓ | ✓ | Same rule as GET /videos/:id |
| GET /videos/:id/download | ✓ | ✓ | Same rule as GET /videos/:id |

---

### Error Catalog

**Error response format:** inherited from `phase-02-auth` (see `## Inherited Conventions`): `{ statusCode: number, error: string, message: string }`.

| Code | HTTP | Message | Trigger |
|------|------|---------|---------|
| FILE_TOO_LARGE | 400 | File exceeds the 10GB upload limit | POST /videos with `file_size_bytes` above 10737418240 |
| VIDEO_NOT_FOUND | 404 | Video not found | GET/POST on a video id that does not exist, OR the video is not `ready` and the requester is not the owner (`phase-03-videos/TD-08`) |
| UPLOAD_ALREADY_COMPLETED | 409 | Upload has already been completed for this video | POST /videos/:id/complete-upload when the video's status is not `draft` |

---

### Events/Messages

#### video.process

**Payload:**

```json
{ "videoId": "uuid" }
```

**Producer:** `VideosService` (per `phase-03-videos/TD-01`, `phase-03-videos/TD-02`) — enqueued from `POST /videos/:id/complete-upload` (SI-03.6)
**Consumer:** `VideoProcessor` (per `phase-03-videos/TD-04`) — standalone worker (SI-03.9, SI-03.10)
**Trigger:** the multipart upload completes successfully
**Delivery semantics:** at-least-once, with automatic retry via BullMQ's `attempts`/`backoff` (per `phase-03-videos/TD-07`)

---

<!-- phase-a-complete -->

## Dependency Map

```
SI-03.1 (no deps)
├── SI-03.2
├── SI-03.3
└── SI-03.4

SI-03.2 + SI-03.3
├── SI-03.5
└── SI-03.7

SI-03.4 + SI-03.5
└── SI-03.6

SI-03.3 + SI-03.7
└── SI-03.8

SI-03.1 + SI-03.3 + SI-03.4
└── SI-03.9

SI-03.2 + SI-03.9
└── SI-03.10
```

Linearized implementation order: SI-03.1 → SI-03.2, SI-03.3, SI-03.4 (parallel) → SI-03.5, SI-03.7 (parallel) → SI-03.6, SI-03.8, SI-03.9 (parallel) → SI-03.10

---

## Deliverables

- [ ] SI-03.1 — Infra: Dependencies, Config Namespaces (Storage + Queue) e Docker Compose
- [ ] SI-03.2 — Video Entity e Migration
- [ ] SI-03.3 — Storage Module (cliente S3 + presigned URLs)
- [ ] SI-03.4 — Queue Module (registro BullMQ + retry/backoff padrão)
- [ ] SI-03.5 — Endpoint POST /videos (iniciar upload multipart)
- [ ] SI-03.6 — Endpoint POST /videos/:id/complete-upload
- [ ] SI-03.7 — Endpoint GET /videos/:id (status/metadata + autorização)
- [ ] SI-03.8 — Endpoints GET /videos/:id/stream e GET /videos/:id/download
- [ ] SI-03.9 — Video Worker Bootstrap (app standalone + module wiring)
- [ ] SI-03.10 — Video Processor (extração de metadados + thumbnail + transição de status)

**Full test suites:**

- [ ] Backend tests pass (`docker compose exec nestjs-api npm test -- --runInBand`)
- [ ] E2E tests pass (`docker compose exec nestjs-api npm run test:e2e`)
- [ ] Type/compilation check passes (`docker compose exec nestjs-api npx tsc --noEmit`)
- [ ] Project builds successfully (`docker compose exec nestjs-api npm run build`)
