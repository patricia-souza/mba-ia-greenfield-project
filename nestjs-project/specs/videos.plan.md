---
subproject: backend
runner: jest+supertest
scope: phase-03-videos
si: SI-03.5, SI-03.6, SI-03.7, SI-03.8
target_file: nestjs-project/test/videos.e2e-spec.ts
---

# Videos Endpoints Test Plan

## Application Overview

The `/videos` resource covers the upload-and-processing pipeline delivered by Fase 03: a client initiates a presigned multipart upload (`POST /videos`), completes it once all parts are uploaded direct-to-storage (`POST /videos/:id/complete-upload`), and reads the resulting video's status/metadata (`GET /videos/:id`) or streams/downloads its content (`GET /videos/:id/stream`, `GET /videos/:id/download`). Authorization follows `phase-03-videos/TD-08`: any video with `status = 'ready'` is publicly readable; any other status is visible only to its owner, and every other caller — anonymous or authenticated non-owner — gets `404 VIDEO_NOT_FOUND` (existence is never revealed).

## Test Scenarios

### 1. POST /videos (SI-03.5)

**Setup:** register + login a test user (owner) via the existing `/auth` flow to obtain an `access_token`; the user's `channel_id` is used as the owning channel.

#### 1.1. initiate-upload-with-valid-body-returns-201

**Covers AC:** #1
**Source:** auto
**Last sync:** 2026-08-12T18:34:20Z

**Steps:**
  1. POST /videos com `Authorization: Bearer <access_token>` e body `{ original_filename: "clip.mp4", mime_type: "video/mp4", file_size_bytes: 52428800 }`
    - expect: status `201`
    - expect: response body tem `id` (uuid), `status: "draft"`, `upload_id` (string) e `parts` (array não-vazio de `{ part_number, url }`)
  2. Consultar o banco pela linha `videos` com o `id` retornado
    - expect: `channel_id` igual ao channel do usuário autenticado; `status = 'draft'`

#### 1.2. initiate-upload-exceeding-size-limit-returns-400

**Covers AC:** #2
**Source:** auto
**Last sync:** 2026-08-12T18:34:20Z

**Steps:**
  1. POST /videos autenticado com `file_size_bytes: 10737418241` (acima do limite de 10GB)
    - expect: status `400`
    - expect: `errorCode: "FILE_TOO_LARGE"`

#### 1.3. initiate-upload-without-auth-returns-401

**Covers AC:** #3
**Source:** auto
**Last sync:** 2026-08-12T18:34:20Z

**Steps:**
  1. POST /videos sem header `Authorization`, com body válido
    - expect: status `401`

#### 1.4. initiate-upload-with-invalid-body-returns-400

**Covers AC:** #4
**Source:** auto
**Last sync:** 2026-08-12T18:34:20Z

**Steps:**
  1. POST /videos autenticado com body faltando `mime_type`
    - expect: status `400`
    - expect: erro de validação no corpo da resposta

---

### 2. POST /videos/:id/complete-upload (SI-03.6)

**Setup:** reaproveita o usuário autenticado de Grupo 1; cria um vídeo `draft` via `POST /videos` antes de cada cenário (ou seed direto via repository quando o cenário exige um status diferente de `draft`).

#### 2.1. complete-upload-with-valid-parts-returns-200

**Covers AC:** #1
**Source:** auto
**Last sync:** 2026-08-12T18:34:20Z

**Steps:**
  1. Criar um vídeo `draft` via `POST /videos` como owner
  2. POST /videos/:id/complete-upload autenticado como owner com `{ parts: [{ part_number: 1, etag: "\"abc\"" }] }`
    - expect: status `200`
    - expect: response body `{ id, status: "processing" }`

#### 2.2. complete-upload-already-completed-returns-409

**Covers AC:** #2
**Source:** auto
**Last sync:** 2026-08-12T18:34:20Z

**Steps:**
  1. Seed um vídeo com `status = 'processing'` pertencente ao owner
  2. POST /videos/:id/complete-upload autenticado como owner
    - expect: status `409`
    - expect: `errorCode: "UPLOAD_ALREADY_COMPLETED"`

#### 2.3. complete-upload-as-non-owner-returns-404

**Covers AC:** #3
**Source:** auto
**Last sync:** 2026-08-12T18:34:20Z

**Steps:**
  1. Criar um vídeo `draft` pertencente ao usuário A
  2. POST /videos/:id/complete-upload autenticado como usuário B (não-owner)
    - expect: status `404`
    - expect: `errorCode: "VIDEO_NOT_FOUND"`

#### 2.4. complete-upload-enqueues-processing-job

**Covers AC:** #4
**Source:** auto
**Last sync:** 2026-08-12T18:34:20Z

**Steps:**
  1. Criar um vídeo `draft` via `POST /videos` como owner
  2. POST /videos/:id/complete-upload autenticado como owner com partes válidas
    - expect: status `200`
    - expect: um job `video.process` com `{ videoId: <id> }` foi adicionado à fila `video-processing` (inspecionar a fila BullMQ de teste)

---

### 3. GET /videos/:id (SI-03.7)

**Setup:** seed vídeos diretamente via repository com cada status (`draft`, `processing`, `ready`, `failed`), associados a um `channel_id` de owner conhecido; `ready` recebe `thumbnail_key` preenchido.

#### 3.1. get-ready-video-without-auth-returns-200-with-thumbnail

**Covers AC:** #1
**Source:** auto
**Last sync:** 2026-08-12T18:34:20Z

**Steps:**
  1. GET /videos/:id de um vídeo `ready`, sem header `Authorization`
    - expect: status `200`
    - expect: response body tem `status: "ready"`, `duration_seconds` (integer) e `thumbnail_url` (string não-nula)

#### 3.2. get-non-ready-video-without-auth-returns-404

**Covers AC:** #2
**Source:** auto
**Last sync:** 2026-08-12T18:34:20Z

**Steps:**
  1. GET /videos/:id de um vídeo `draft`, sem `Authorization`
    - expect: status `404`
    - expect: `errorCode: "VIDEO_NOT_FOUND"`
  2. GET /videos/:id do mesmo vídeo `draft`, autenticado como um usuário que não é o owner
    - expect: status `404`
    - expect: `errorCode: "VIDEO_NOT_FOUND"`

#### 3.3. get-non-ready-video-as-owner-returns-200

**Covers AC:** #3
**Source:** auto
**Last sync:** 2026-08-12T18:34:20Z

**Steps:**
  1. GET /videos/:id de um vídeo `processing`, autenticado como o owner
    - expect: status `200`
    - expect: `status: "processing"`

#### 3.4. get-nonexistent-video-returns-404

**Covers AC:** #4
**Source:** auto
**Last sync:** 2026-08-12T18:34:20Z

**Steps:**
  1. GET /videos/:id com um `id` (uuid) que não existe no banco
    - expect: status `404`
    - expect: `errorCode: "VIDEO_NOT_FOUND"`

---

### 4. GET /videos/:id/stream e GET /videos/:id/download (SI-03.8)

**Setup:** reaproveita os vídeos seedados em Grupo 3 (`ready` e `draft`).

#### 4.1. stream-ready-video-returns-302-redirect

**Covers AC:** #1
**Source:** auto
**Last sync:** 2026-08-12T18:34:20Z

**Steps:**
  1. GET /videos/:id/stream de um vídeo `ready`, sem `Authorization`
    - expect: status `302`
    - expect: header `Location` presente e apontando para uma URL do storage configurado

#### 4.2. download-ready-video-returns-302-with-attachment-disposition

**Covers AC:** #2
**Source:** auto
**Last sync:** 2026-08-12T18:34:20Z

**Steps:**
  1. GET /videos/:id/download de um vídeo `ready`, sem `Authorization`
    - expect: status `302`
    - expect: header `Location` contém `response-content-disposition=attachment`

#### 4.3. stream-and-download-non-ready-as-non-owner-return-404

**Covers AC:** #3
**Source:** auto
**Last sync:** 2026-08-12T18:34:20Z

**Steps:**
  1. GET /videos/:id/stream de um vídeo `draft`, autenticado como não-owner
    - expect: status `404`
    - expect: `errorCode: "VIDEO_NOT_FOUND"`
  2. GET /videos/:id/download do mesmo vídeo `draft`, autenticado como não-owner
    - expect: status `404`
    - expect: `errorCode: "VIDEO_NOT_FOUND"`
