import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { getQueueToken } from '@nestjs/bullmq';
import { DataSource, Repository } from 'typeorm';
import type { Queue } from 'bullmq';
import storageConfig from '../config/storage.config';
import queueConfig from '../config/queue.config';
import { StorageModule } from '../storage/storage.module';
import { StorageService } from '../storage/storage.service';
import { QueueModule } from '../queue/queue.module';
import { User } from '../users/entities/user.entity';
import { Channel } from '../channels/entities/channel.entity';
import { Video, VideoStatus } from '../videos/entities/video.entity';
import { VIDEO_PROCESSING_QUEUE } from '../queue/queue.constants';

const execFileAsync = promisify(execFile);

// Relies on the video-worker docker-compose service's own long-running
// process (already running VideoProcessor against the same Redis/Postgres/
// MinIO) to consume the jobs added here — this file only produces the job
// and polls the DB for the outcome, per the "real queue + real MinIO"
// integration strategy. Must run inside the video-worker container (needs
// the real `ffmpeg` CLI to synthesize a sample video).
describe('VideoProcessor (integration)', () => {
  let module: TestingModule;
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let storageService: StorageService;
  let queue: Queue;
  let channelId: string;
  let sampleVideoBuffer: Buffer;

  beforeAll(async () => {
    const tmpFile = path.join(os.tmpdir(), `sample-${Date.now()}.mp4`);
    await execFileAsync('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=1:size=64x64:rate=5',
      '-pix_fmt',
      'yuv420p',
      tmpFile,
    ]);
    sampleVideoBuffer = await fs.promises.readFile(tmpFile);
    await fs.promises.unlink(tmpFile);

    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          load: [storageConfig, queueConfig],
          isGlobal: true,
        }),
        TypeOrmModule.forRoot({
          type: 'postgres',
          host: process.env.DB_HOST ?? 'localhost',
          port: Number(process.env.DB_PORT ?? 5432),
          username: process.env.DB_USERNAME ?? 'streamtube',
          password: process.env.DB_PASSWORD ?? 'streamtube',
          database: process.env.DB_DATABASE ?? 'streamtube',
          entities: [User, Channel, Video],
          synchronize: true,
        }),
        StorageModule,
        QueueModule,
      ],
    }).compile();

    dataSource = module.get(DataSource);
    videoRepository = dataSource.getRepository(Video);
    storageService = module.get(StorageService);
    queue = module.get<Queue>(getQueueToken(VIDEO_PROCESSING_QUEUE));
  });

  afterAll(async () => {
    await module.close();
  });

  beforeEach(async () => {
    await dataSource.query('DELETE FROM "videos"');
    await dataSource.query('DELETE FROM "refresh_tokens"');
    await dataSource.query('DELETE FROM "verification_tokens"');
    await dataSource.query('DELETE FROM "channels"');
    await dataSource.query('DELETE FROM "users"');

    const userRepository = dataSource.getRepository(User);
    const channelRepository = dataSource.getRepository(Channel);
    const suffix = randomUUID();
    const user = await userRepository.save(
      userRepository.create({
        email: `owner-${suffix}@example.com`,
        password: 'hashed',
      }),
    );
    const channel = await channelRepository.save(
      channelRepository.create({
        name: 'owner',
        nickname: `owner-${suffix}`.slice(0, 50),
        user_id: user.id,
      }),
    );
    channelId = channel.id;
  });

  async function waitUntilLeftProcessing(
    videoId: string,
    timeoutMs: number,
  ): Promise<Video> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const video = await videoRepository.findOneBy({ id: videoId });
      if (video && video.status !== VideoStatus.PROCESSING) {
        return video;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(
      `Video ${videoId} did not leave 'processing' status within ${timeoutMs}ms`,
    );
  }

  it('should extract duration, generate a thumbnail, and mark the video ready', async () => {
    const video = await videoRepository.save(
      videoRepository.create({
        channel_id: channelId,
        status: VideoStatus.PROCESSING,
        original_key: `${randomUUID()}/original.mp4`,
        original_filename: 'sample.mp4',
        mime_type: 'video/mp4',
        file_size_bytes: String(sampleVideoBuffer.length),
      }),
    );
    await storageService.putObject(
      video.original_key,
      sampleVideoBuffer,
      'video/mp4',
    );

    await queue.add('process', { videoId: video.id });

    const result = await waitUntilLeftProcessing(video.id, 20000);

    expect(result.status).toBe(VideoStatus.READY);
    expect(result.duration_seconds).toBeGreaterThanOrEqual(0);
    expect(result.thumbnail_key).toBe(`${video.id}/thumbnail.jpg`);
  }, 25000);

  it('should mark the video failed with processing_error after exhausting retries when the source file is missing', async () => {
    const video = await videoRepository.save(
      videoRepository.create({
        channel_id: channelId,
        status: VideoStatus.PROCESSING,
        original_key: `${randomUUID()}/original.mp4`,
        original_filename: 'missing.mp4',
        mime_type: 'video/mp4',
        file_size_bytes: '10',
      }),
    );

    await queue.add('process', { videoId: video.id });

    const result = await waitUntilLeftProcessing(video.id, 30000);

    expect(result.status).toBe(VideoStatus.FAILED);
    expect(result.processing_error).toBeTruthy();
  }, 35000);
});
