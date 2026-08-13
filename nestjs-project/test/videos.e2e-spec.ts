import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import { getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { AppModule } from '../src/app.module';
import { VIDEO_PROCESSING_QUEUE } from '../src/queue/queue.constants';
import { AuthService } from '../src/auth/auth.service';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { Video, VideoStatus } from '../src/videos/entities/video.entity';

describe('videos', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let throttlerStorage: ThrottlerStorageService;
  let queue: Queue;

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(
      new DomainExceptionFilter(),
      new ValidationExceptionFilter(),
    );
    await app.init();

    dataSource = moduleFixture.get(DataSource);
    throttlerStorage =
      moduleFixture.get<ThrottlerStorageService>(ThrottlerStorage);
    queue = moduleFixture.get<Queue>(getQueueToken(VIDEO_PROCESSING_QUEUE));
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await dataSource.query('DELETE FROM "videos"');
    await cleanAllTables(dataSource);
    throttlerStorage.storage.clear();
  });

  async function registerConfirmAndLogin(
    email: string,
    password = 'password123',
  ): Promise<{ access_token: string }> {
    const authService = app.get(AuthService);
    const mailServiceInstance = (authService as any).mailService;
    let capturedToken = '';
    jest
      .spyOn(mailServiceInstance, 'sendConfirmationEmail')
      .mockImplementationOnce((_e: string, _n: string, t: string) => {
        capturedToken = t;
      });
    await request(app.getHttpServer())
      .post('/auth/register')
      .send({ email, password });
    await request(app.getHttpServer())
      .get('/auth/confirm-email')
      .query({ token: capturedToken });
    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email, password });
    return { access_token: res.body.access_token };
  }

  // 1. POST /videos (SI-03.5)

  it('initiate-upload-with-valid-body-returns-201', async () => {
    const { access_token } = await registerConfirmAndLogin(
      'uploader1@example.com',
    );

    const res = await request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${access_token}`)
      .send({
        original_filename: 'clip.mp4',
        mime_type: 'video/mp4',
        file_size_bytes: 52428800,
      })
      .expect(201);

    expect(res.body.id).toBeDefined();
    expect(res.body.status).toBe('draft');
    expect(res.body.upload_id).toBeDefined();
    expect(Array.isArray(res.body.parts)).toBe(true);
    expect(res.body.parts.length).toBeGreaterThan(0);

    const saved = await dataSource.query(
      'SELECT channel_id, status FROM "videos" WHERE id = $1',
      [res.body.id],
    );
    expect(saved).toHaveLength(1);
    expect(saved[0].status).toBe('draft');
  });

  it('initiate-upload-exceeding-size-limit-returns-400', async () => {
    const { access_token } = await registerConfirmAndLogin(
      'uploader2@example.com',
    );

    const res = await request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${access_token}`)
      .send({
        original_filename: 'clip.mp4',
        mime_type: 'video/mp4',
        file_size_bytes: 10737418241,
      })
      .expect(400);

    expect(res.body.error).toBe('FILE_TOO_LARGE');
  });

  it('initiate-upload-without-auth-returns-401', async () => {
    await request(app.getHttpServer())
      .post('/videos')
      .send({
        original_filename: 'clip.mp4',
        mime_type: 'video/mp4',
        file_size_bytes: 1024,
      })
      .expect(401);
  });

  it('initiate-upload-with-invalid-body-returns-400', async () => {
    const { access_token } = await registerConfirmAndLogin(
      'uploader3@example.com',
    );

    await request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${access_token}`)
      .send({ original_filename: 'clip.mp4', file_size_bytes: 1024 })
      .expect(400);
  });

  // 2. POST /videos/:id/complete-upload (SI-03.6)

  async function initiateAndUploadPart(
    accessToken: string,
  ): Promise<{ id: string; etag: string }> {
    const initRes = await request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({
        original_filename: 'clip.mp4',
        mime_type: 'video/mp4',
        file_size_bytes: 10,
      });

    const putResponse = await fetch(initRes.body.parts[0].url, {
      method: 'PUT',
      body: Buffer.from('0123456789'),
    });
    const etag = putResponse.headers.get('etag')!;

    return { id: initRes.body.id, etag };
  }

  it('complete-upload-with-valid-parts-returns-200', async () => {
    const { access_token } = await registerConfirmAndLogin(
      'completer1@example.com',
    );
    const { id, etag } = await initiateAndUploadPart(access_token);

    const res = await request(app.getHttpServer())
      .post(`/videos/${id}/complete-upload`)
      .set('Authorization', `Bearer ${access_token}`)
      .send({ parts: [{ part_number: 1, etag }] })
      .expect(200);

    expect(res.body).toEqual({ id, status: 'processing' });
  });

  it('complete-upload-already-completed-returns-409', async () => {
    const { access_token } = await registerConfirmAndLogin(
      'completer2@example.com',
    );
    const { id, etag } = await initiateAndUploadPart(access_token);

    await request(app.getHttpServer())
      .post(`/videos/${id}/complete-upload`)
      .set('Authorization', `Bearer ${access_token}`)
      .send({ parts: [{ part_number: 1, etag }] })
      .expect(200);

    const res = await request(app.getHttpServer())
      .post(`/videos/${id}/complete-upload`)
      .set('Authorization', `Bearer ${access_token}`)
      .send({ parts: [{ part_number: 1, etag }] })
      .expect(409);

    expect(res.body.error).toBe('UPLOAD_ALREADY_COMPLETED');
  });

  it('complete-upload-as-non-owner-returns-404', async () => {
    const owner = await registerConfirmAndLogin('completer3-owner@example.com');
    const other = await registerConfirmAndLogin('completer3-other@example.com');
    const { id, etag } = await initiateAndUploadPart(owner.access_token);

    const res = await request(app.getHttpServer())
      .post(`/videos/${id}/complete-upload`)
      .set('Authorization', `Bearer ${other.access_token}`)
      .send({ parts: [{ part_number: 1, etag }] })
      .expect(404);

    expect(res.body.error).toBe('VIDEO_NOT_FOUND');
  });

  it('complete-upload-enqueues-processing-job', async () => {
    const { access_token } = await registerConfirmAndLogin(
      'completer4@example.com',
    );
    const { id, etag } = await initiateAndUploadPart(access_token);

    await request(app.getHttpServer())
      .post(`/videos/${id}/complete-upload`)
      .set('Authorization', `Bearer ${access_token}`)
      .send({ parts: [{ part_number: 1, etag }] })
      .expect(200);

    const jobs = await queue.getJobs(['waiting', 'active', 'completed']);
    const matchingJob = jobs.find((j) => j.data.videoId === id);
    expect(matchingJob).toBeDefined();
  });

  // 3. GET /videos/:id (SI-03.7)

  async function getChannelIdByEmail(email: string): Promise<string> {
    const rows = await dataSource.query(
      'SELECT c.id FROM channels c JOIN users u ON u.id = c.user_id WHERE u.email = $1',
      [email],
    );
    return rows[0].id;
  }

  async function seedVideo(
    channelId: string,
    status: VideoStatus,
    overrides: Partial<Video> = {},
  ): Promise<string> {
    const videoRepository = dataSource.getRepository(Video);
    const video = await videoRepository.save(
      videoRepository.create({
        channel_id: channelId,
        status,
        original_key: 'seed/original.mp4',
        original_filename: 'clip.mp4',
        mime_type: 'video/mp4',
        file_size_bytes: '10',
        ...overrides,
      }),
    );
    return video.id;
  }

  it('get-ready-video-without-auth-returns-200-with-thumbnail', async () => {
    await registerConfirmAndLogin('viewer1@example.com');
    const channelId = await getChannelIdByEmail('viewer1@example.com');
    const videoId = await seedVideo(channelId, VideoStatus.READY, {
      thumbnail_key: 'seed/thumb.jpg',
      duration_seconds: 12,
    });

    const res = await request(app.getHttpServer())
      .get(`/videos/${videoId}`)
      .expect(200);

    expect(res.body.status).toBe('ready');
    expect(res.body.duration_seconds).toBe(12);
    expect(typeof res.body.thumbnail_url).toBe('string');
  });

  it('get-non-ready-video-without-auth-returns-404', async () => {
    await registerConfirmAndLogin('viewer2@example.com');
    const channelId = await getChannelIdByEmail('viewer2@example.com');
    const videoId = await seedVideo(channelId, VideoStatus.DRAFT);

    const res1 = await request(app.getHttpServer())
      .get(`/videos/${videoId}`)
      .expect(404);
    expect(res1.body.error).toBe('VIDEO_NOT_FOUND');

    const other = await registerConfirmAndLogin('viewer2-other@example.com');
    const res2 = await request(app.getHttpServer())
      .get(`/videos/${videoId}`)
      .set('Authorization', `Bearer ${other.access_token}`)
      .expect(404);
    expect(res2.body.error).toBe('VIDEO_NOT_FOUND');
  });

  it('get-non-ready-video-as-owner-returns-200', async () => {
    const { access_token } = await registerConfirmAndLogin(
      'viewer3@example.com',
    );
    const channelId = await getChannelIdByEmail('viewer3@example.com');
    const videoId = await seedVideo(channelId, VideoStatus.PROCESSING);

    const res = await request(app.getHttpServer())
      .get(`/videos/${videoId}`)
      .set('Authorization', `Bearer ${access_token}`)
      .expect(200);

    expect(res.body.status).toBe('processing');
  });

  it('get-nonexistent-video-returns-404', async () => {
    const res = await request(app.getHttpServer())
      .get('/videos/00000000-0000-0000-0000-000000000000')
      .expect(404);

    expect(res.body.error).toBe('VIDEO_NOT_FOUND');
  });

  // 4. GET /videos/:id/stream, GET /videos/:id/download (SI-03.8)

  it('stream-ready-video-returns-302-redirect', async () => {
    await registerConfirmAndLogin('streamer1@example.com');
    const channelId = await getChannelIdByEmail('streamer1@example.com');
    const videoId = await seedVideo(channelId, VideoStatus.READY);

    const res = await request(app.getHttpServer())
      .get(`/videos/${videoId}/stream`)
      .redirects(0)
      .expect(302);

    expect(res.headers.location).toMatch(/^http/);
  });

  it('download-ready-video-returns-302-with-attachment-disposition', async () => {
    await registerConfirmAndLogin('streamer2@example.com');
    const channelId = await getChannelIdByEmail('streamer2@example.com');
    const videoId = await seedVideo(channelId, VideoStatus.READY);

    const res = await request(app.getHttpServer())
      .get(`/videos/${videoId}/download`)
      .redirects(0)
      .expect(302);

    expect(decodeURIComponent(res.headers.location)).toContain(
      'response-content-disposition=attachment',
    );
  });

  it('stream-and-download-non-ready-as-non-owner-return-404', async () => {
    await registerConfirmAndLogin('streamer3-owner@example.com');
    const channelId = await getChannelIdByEmail('streamer3-owner@example.com');
    const videoId = await seedVideo(channelId, VideoStatus.DRAFT);
    const other = await registerConfirmAndLogin('streamer3-other@example.com');

    const streamRes = await request(app.getHttpServer())
      .get(`/videos/${videoId}/stream`)
      .set('Authorization', `Bearer ${other.access_token}`)
      .expect(404);
    expect(streamRes.body.error).toBe('VIDEO_NOT_FOUND');

    const downloadRes = await request(app.getHttpServer())
      .get(`/videos/${videoId}/download`)
      .set('Authorization', `Bearer ${other.access_token}`)
      .expect(404);
    expect(downloadRes.body.error).toBe('VIDEO_NOT_FOUND');
  });
});
