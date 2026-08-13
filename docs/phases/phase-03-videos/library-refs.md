---
libs:
  "bullmq":
    version: "latest"
    context7_id: "/taskforcesh/bullmq"
    fetched_at: "2026-08-12T14:49:00-03:00"
  "@nestjs/bullmq":
    version: "latest"
    context7_id: "/nestjs/docs.nestjs.com"
    fetched_at: "2026-08-12T14:49:00-03:00"
  "@aws-sdk/client-s3":
    version: "latest"
    context7_id: "/aws/aws-sdk-js-v3"
    fetched_at: "2026-08-12T14:49:00-03:00"
  "@aws-sdk/s3-request-presigner":
    version: "latest"
    context7_id: "/aws/aws-sdk-js-v3"
    fetched_at: "2026-08-12T14:49:00-03:00"
  "fluent-ffmpeg":
    version: "latest"
    context7_id: "/fluent-ffmpeg/node-fluent-ffmpeg"
    fetched_at: "2026-08-12T14:49:00-03:00"
sources_mtime:
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-08-12T14:45:12-03:00"
---

# Library Reference Cache — phase-03-videos

### bullmq

Underlying queue engine behind `@nestjs/bullmq`. Use when wiring the raw `Queue`/`Worker` primitives or configuring retry/backoff at the job level.

**Inject a Queue into a service:**
```typescript
import { Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';

@Injectable()
export class VideoProcessingService {
  constructor(@InjectQueue('video-processing') private queue: Queue) {}
}
```

**Retry / backoff strategy (relevant to TD-07 — queue-native automatic retry):**
```typescript
await queue.add(
  'process-video',
  { videoId },
  {
    attempts: 3,
    backoff: { type: 'exponential', delay: 1000 },
  },
);
```
Fixed-delay backoff (`{ type: 'fixed', delay: 1000 }`) is also available when exponential isn't desired.

**Processor (worker) skeleton:** extend `WorkerHost`, decorate with `@Processor('queue-name')`, implement `process(job)`, and use `@OnWorkerEvent()` for lifecycle hooks. Register the processor class as a provider.

### @nestjs/bullmq

Official NestJS integration module (docs sourced from `nestjs/docs.nestjs.com` — no dedicated `@nestjs/bullmq` Context7 entry exists; `nestjs/bull` mirrors the same guide).

**Module registration:**
```typescript
import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';

@Module({
  imports: [
    BullModule.forRoot({
      connection: { host: 'redis', port: 6379 }, // Docker Compose service name, not localhost
    }),
    BullModule.registerQueue({ name: 'video-processing' }),
  ],
})
export class AppModule {}
```

**Consumer (processor) class:**
```typescript
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';

@Processor('video-processing')
export class VideoProcessor extends WorkerHost {
  async process(job: Job): Promise<void> {
    // job.data carries the payload
  }
}
```

**Injecting the queue into a producer service:**
```typescript
import { Injectable } from '@nestjs/common';
import { Queue } from 'bullmq';
import { InjectQueue } from '@nestjs/bullmq';

@Injectable()
export class VideoService {
  constructor(@InjectQueue('video-processing') private queue: Queue) {}
}
```

Request-scoped consumers are supported via `@Processor({ name: '...', scope: Scope.REQUEST })` when a fresh instance per job is needed (not expected to apply to TD-04's standalone worker, which runs as its own process, but documented for completeness).

### @aws-sdk/client-s3

**Multipart upload flow (TD-02 — presigned multipart, direct-to-storage):**
```typescript
import {
  S3Client,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
} from '@aws-sdk/client-s3';

const { UploadId } = await s3.send(
  new CreateMultipartUploadCommand({ Bucket, Key }),
);

// Per part (client uploads directly to storage using a presigned URL per part —
// see @aws-sdk/s3-request-presigner section below for signing UploadPartCommand)
const { ETag } = await s3.send(
  new UploadPartCommand({ Bucket, Key, UploadId, PartNumber, ContentLength }),
);

await s3.send(
  new CompleteMultipartUploadCommand({
    Bucket,
    Key,
    UploadId,
    MultipartUpload: { Parts: [{ PartNumber, ETag }] },
  }),
);

// On failure/timeout, clean up:
await s3.send(new AbortMultipartUploadCommand({ Bucket, Key, UploadId }));
```

Relevant to TD-03 (single bucket, ID-prefixed keys): `Key` should be composed as `{videoId}/original.<ext>`, `{videoId}/thumbnail.jpg`, etc., all within the one configured bucket.

### @aws-sdk/s3-request-presigner

**Presigned GET (TD-06 — 302 redirect to presigned GET URL for streaming/download):**
```typescript
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';

const command = new GetObjectCommand({ Bucket, Key });
const url = await getSignedUrl(s3Client, command, { expiresIn: 3600 });
// Controller then issues res.redirect(302, url)
```

**Presigned PUT / UploadPart (TD-02 — direct-to-storage upload):**
```typescript
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { PutObjectCommand } from '@aws-sdk/client-s3';

const command = new PutObjectCommand({ Bucket, Key, ContentType });
const url = await getSignedUrl(s3Client, command, { expiresIn: 3600 });
```
The same `getSignedUrl(client, command, { expiresIn })` pattern signs `UploadPartCommand` instances for each multipart chunk. `expiresIn` defaults to 900s if omitted — TDs implying short-lived links (streaming/upload) should set it explicitly rather than rely on the default.

### fluent-ffmpeg

**Metadata extraction (ffprobe):**
```typescript
import ffmpeg from 'fluent-ffmpeg';

ffmpeg.ffprobe('/path/to/file.mp4', (err, metadata) => {
  // metadata.streams, metadata.format (duration, codec, resolution, etc.)
});
```

**Thumbnail generation ("frame from the video" capability):**
```typescript
ffmpeg('/path/to/video.mp4')
  .on('filenames', (filenames) => {})
  .on('end', () => {})
  .screenshots({
    count: 1,               // or use `timestamps: ['10%']` for a specific frame
    folder: '/path/to/output',
    filename: 'thumbnail.jpg',
    size: '320x240',
  });
```
`screenshots()` (aliases: `thumbnail()`, `thumbnails()`, `screenshot()`) does not work on input streams and should be driven from a file already materialized on local/worker disk (i.e., after the worker pulls the original from object storage, per TD-04's standalone-worker architecture).
