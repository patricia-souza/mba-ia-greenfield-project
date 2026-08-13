import { Test, TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import queueConfig from '../config/queue.config';
import { QueueModule } from './queue.module';
import { VIDEO_PROCESSING_QUEUE } from './queue.constants';

describe('QueueModule', () => {
  let module: TestingModule;

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ load: [queueConfig], isGlobal: true }),
        QueueModule,
      ],
    }).compile();
  });

  afterAll(async () => {
    await module.close();
  });

  it('should compile successfully and resolve the video-processing queue', () => {
    expect(module).toBeDefined();

    const queue = module.get<Queue>(getQueueToken(VIDEO_PROCESSING_QUEUE));
    expect(queue).toBeDefined();
    expect(queue.name).toBe(VIDEO_PROCESSING_QUEUE);
  });

  it('should apply default job options (attempts + exponential backoff) when a job is added without explicit options', async () => {
    const queue = module.get<Queue>(getQueueToken(VIDEO_PROCESSING_QUEUE));

    // videoId is a well-shaped but nonexistent UUID, not an arbitrary payload:
    // this queue name is shared with the real video-worker service, which may
    // pick this job up before the test can inspect/remove it (per TD-01, any
    // consumer registered on 'video-processing' processes every job added to
    // it, real or test). A real-looking id keeps that pickup a harmless no-op
    // (VideoProcessor throws "Video not found" and moves on) instead of an
    // `undefined` id, which TypeORM's `where` silently drops rather than
    // rejecting — risking a match against an unrelated real video row.
    const job = await queue.add('test-job', {
      videoId: '00000000-0000-0000-0000-000000000000',
    });

    expect(job.opts.attempts).toBe(3);
    expect(job.opts.backoff).toEqual({ type: 'exponential', delay: 1000 });
  });
});
