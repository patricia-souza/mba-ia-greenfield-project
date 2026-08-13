import { Test, TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { getQueueToken } from '@nestjs/bullmq';
import { DataSource } from 'typeorm';
import type { Queue } from 'bullmq';
import storageConfig from '../config/storage.config';
import queueConfig from '../config/queue.config';
import { VIDEO_PROCESSING_QUEUE } from '../queue/queue.constants';
import { User } from '../users/entities/user.entity';
import { Channel } from '../channels/entities/channel.entity';
import { Video, VideoStatus } from './entities/video.entity';
import { VideosModule } from './videos.module';
import { VideosService } from './videos.service';

describe('VideosService (integration)', () => {
  let module: TestingModule;
  let service: VideosService;
  let dataSource: DataSource;
  let queue: Queue;
  let userId: string;
  let channelId: string;

  beforeAll(async () => {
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
        VideosModule,
      ],
    }).compile();

    service = module.get(VideosService);
    dataSource = module.get(DataSource);
    queue = module.get<Queue>(getQueueToken(VIDEO_PROCESSING_QUEUE));
  }, 15000);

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

    const user = await userRepository.save(
      userRepository.create({ email: 'owner@example.com', password: 'hashed' }),
    );
    const channel = await channelRepository.save(
      channelRepository.create({
        name: 'owner',
        nickname: 'owner',
        user_id: user.id,
      }),
    );
    userId = user.id;
    channelId = channel.id;
  });

  it('should persist a draft video row owned by the caller channel', async () => {
    const result = await service.initiateUpload(userId, {
      original_filename: 'clip.mp4',
      mime_type: 'video/mp4',
      file_size_bytes: 1024,
    });

    const videoRepository = dataSource.getRepository(Video);
    const saved = await videoRepository.findOneBy({ id: result.id });

    expect(saved).not.toBeNull();
    expect(saved?.status).toBe(VideoStatus.DRAFT);
    expect(saved?.original_key).toBe(`${result.id}/original.mp4`);
    expect(saved?.storage_upload_id).toBe(result.upload_id);
  });

  it('should complete the multipart upload against real MinIO, transition to processing, and enqueue a job', async () => {
    const initiated = await service.initiateUpload(userId, {
      original_filename: 'clip.mp4',
      mime_type: 'video/mp4',
      file_size_bytes: 10,
    });

    const putResponse = await fetch(initiated.parts[0].url, {
      method: 'PUT',
      body: Buffer.from('0123456789'),
    });
    const etag = putResponse.headers.get('etag');
    expect(etag).toBeTruthy();

    const result = await service.completeUpload(initiated.id, userId, {
      parts: [{ part_number: 1, etag: etag! }],
    });

    expect(result.status).toBe(VideoStatus.PROCESSING);

    const videoRepository = dataSource.getRepository(Video);
    const saved = await videoRepository.findOneBy({ id: initiated.id });
    expect(saved?.status).toBe(VideoStatus.PROCESSING);
    expect(saved?.storage_upload_id).toBeNull();

    const jobs = await queue.getJobs(['waiting', 'active', 'completed']);
    const matchingJob = jobs.find((j) => j.data.videoId === initiated.id);
    expect(matchingJob).toBeDefined();
  });

  describe('findOneForViewer', () => {
    it('should return a ready video without auth, including a presigned thumbnail_url', async () => {
      const videoRepository = dataSource.getRepository(Video);
      const video = await videoRepository.save(
        videoRepository.create({
          channel_id: channelId,
          status: VideoStatus.READY,
          original_key: 'x/original.mp4',
          thumbnail_key: 'x/thumbnail.jpg',
          duration_seconds: 10,
          original_filename: 'clip.mp4',
          mime_type: 'video/mp4',
          file_size_bytes: '10',
        }),
      );

      const result = await service.findOneForViewer(video.id, undefined);

      expect(result.status).toBe(VideoStatus.READY);
      expect(result.thumbnail_url).toMatch(/^http/);
    });

    it('should reject a non-ready video requested without auth', async () => {
      const videoRepository = dataSource.getRepository(Video);
      const video = await videoRepository.save(
        videoRepository.create({
          channel_id: channelId,
          status: VideoStatus.PROCESSING,
          original_key: 'x/original.mp4',
          original_filename: 'clip.mp4',
          mime_type: 'video/mp4',
          file_size_bytes: '10',
        }),
      );

      await expect(
        service.findOneForViewer(video.id, undefined),
      ).rejects.toThrow('Video not found');
    });

    it('should return a non-ready video when requested by its owner', async () => {
      const videoRepository = dataSource.getRepository(Video);
      const video = await videoRepository.save(
        videoRepository.create({
          channel_id: channelId,
          status: VideoStatus.DRAFT,
          original_key: 'x/original.mp4',
          original_filename: 'clip.mp4',
          mime_type: 'video/mp4',
          file_size_bytes: '10',
        }),
      );

      const result = await service.findOneForViewer(video.id, userId);

      expect(result.status).toBe(VideoStatus.DRAFT);
    });
  });
});
