import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { getQueueToken } from '@nestjs/bullmq';
import type { Repository } from 'typeorm';
import type { Queue } from 'bullmq';
import { ChannelsService } from '../channels/channels.service';
import { StorageService } from '../storage/storage.service';
import {
  FileTooLargeException,
  UploadAlreadyCompletedException,
  VideoNotFoundException,
} from '../common/exceptions/domain.exception';
import { VIDEO_PROCESSING_QUEUE } from '../queue/queue.constants';
import { Video, VideoStatus } from './entities/video.entity';
import { VideosService } from './videos.service';
import { MAX_FILE_SIZE_BYTES } from './videos.constants';

describe('VideosService (unit)', () => {
  let service: VideosService;
  let videoRepository: jest.Mocked<Partial<Repository<Video>>>;
  let channelsService: jest.Mocked<Partial<ChannelsService>>;
  let storageService: jest.Mocked<Partial<StorageService>>;
  let queue: jest.Mocked<Partial<Queue>>;

  const channelId = 'channel-1';
  const userId = 'user-1';

  beforeEach(async () => {
    videoRepository = {
      create: jest.fn((data) => data) as any,
      save: jest.fn((entity) =>
        Promise.resolve({ id: 'video-1', ...entity }),
      ) as any,
      findOneBy: jest.fn() as any,
    };
    channelsService = {
      findByUserId: jest.fn().mockResolvedValue({ id: channelId }),
    };
    storageService = {
      createMultipartUpload: jest.fn().mockResolvedValue('upload-1'),
      getPresignedPartUrls: jest
        .fn()
        .mockResolvedValue([{ part_number: 1, url: 'http://presigned/1' }]),
      completeMultipartUpload: jest.fn().mockResolvedValue(undefined),
      getPresignedGetUrl: jest.fn().mockResolvedValue('http://presigned/thumb'),
    };
    queue = {
      add: jest.fn().mockResolvedValue({ id: 'job-1' }) as any,
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        VideosService,
        { provide: getRepositoryToken(Video), useValue: videoRepository },
        { provide: ChannelsService, useValue: channelsService },
        { provide: StorageService, useValue: storageService },
        { provide: getQueueToken(VIDEO_PROCESSING_QUEUE), useValue: queue },
      ],
    }).compile();

    service = module.get(VideosService);
  });

  it('should throw FileTooLargeException when file_size_bytes exceeds the 10GB cap', async () => {
    await expect(
      service.initiateUpload(userId, {
        original_filename: 'clip.mp4',
        mime_type: 'video/mp4',
        file_size_bytes: MAX_FILE_SIZE_BYTES + 1,
      }),
    ).rejects.toThrow(FileTooLargeException);

    expect(channelsService.findByUserId).not.toHaveBeenCalled();
  });

  it('should create a draft video and initiate a multipart upload for a valid request', async () => {
    const result = await service.initiateUpload(userId, {
      original_filename: 'clip.mp4',
      mime_type: 'video/mp4',
      file_size_bytes: 1024,
    });

    expect(channelsService.findByUserId).toHaveBeenCalledWith(userId);
    expect(storageService.createMultipartUpload).toHaveBeenCalledWith(
      expect.stringContaining('/original.mp4'),
      'video/mp4',
    );
    expect(storageService.getPresignedPartUrls).toHaveBeenCalledWith(
      expect.any(String),
      'upload-1',
      1,
    );
    expect(result.status).toBe(VideoStatus.DRAFT);
    expect(result.upload_id).toBe('upload-1');
    expect(result.parts).toEqual([
      { part_number: 1, url: 'http://presigned/1' },
    ]);
  });

  it('should request one presigned part per UPLOAD_PART_SIZE_BYTES chunk', async () => {
    await service.initiateUpload(userId, {
      original_filename: 'clip.mp4',
      mime_type: 'video/mp4',
      file_size_bytes: 250 * 1024 * 1024, // 250MB → 3 parts of 100MB
    });

    expect(storageService.getPresignedPartUrls).toHaveBeenCalledWith(
      expect.any(String),
      'upload-1',
      3,
    );
  });

  describe('completeUpload', () => {
    const videoId = 'video-1';

    it('should throw UploadAlreadyCompletedException when the video is not in draft status', async () => {
      (videoRepository.findOneBy as jest.Mock).mockResolvedValue({
        id: videoId,
        status: VideoStatus.PROCESSING,
      });

      await expect(
        service.completeUpload(videoId, userId, {
          parts: [{ part_number: 1, etag: 'abc' }],
        }),
      ).rejects.toThrow(UploadAlreadyCompletedException);

      expect(storageService.completeMultipartUpload).not.toHaveBeenCalled();
      expect(queue.add).not.toHaveBeenCalled();
    });

    it('should throw VideoNotFoundException when the video does not belong to the caller channel', async () => {
      (videoRepository.findOneBy as jest.Mock).mockResolvedValue(null);

      await expect(
        service.completeUpload(videoId, userId, {
          parts: [{ part_number: 1, etag: 'abc' }],
        }),
      ).rejects.toThrow(VideoNotFoundException);
    });

    it('should complete the multipart upload, set status to processing, and enqueue a processing job', async () => {
      (videoRepository.findOneBy as jest.Mock).mockResolvedValue({
        id: videoId,
        status: VideoStatus.DRAFT,
        original_key: `${videoId}/original.mp4`,
        storage_upload_id: 'upload-1',
      });

      const result = await service.completeUpload(videoId, userId, {
        parts: [{ part_number: 1, etag: 'abc' }],
      });

      expect(storageService.completeMultipartUpload).toHaveBeenCalledWith(
        `${videoId}/original.mp4`,
        'upload-1',
        [{ part_number: 1, etag: 'abc' }],
      );
      expect(videoRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({
          status: VideoStatus.PROCESSING,
          storage_upload_id: null,
        }),
      );
      expect(queue.add).toHaveBeenCalledWith('process', { videoId });
      expect(result).toEqual({ id: videoId, status: VideoStatus.PROCESSING });
    });
  });

  describe('findOneForViewer', () => {
    const videoId = 'video-1';

    it('should throw VideoNotFoundException when the video does not exist', async () => {
      (videoRepository.findOneBy as jest.Mock).mockResolvedValue(null);

      await expect(
        service.findOneForViewer(videoId, undefined),
      ).rejects.toThrow(VideoNotFoundException);
    });

    it('should return the video with thumbnail_url when ready, without requiring auth', async () => {
      (videoRepository.findOneBy as jest.Mock).mockResolvedValue({
        id: videoId,
        status: VideoStatus.READY,
        duration_seconds: 42,
        thumbnail_key: `${videoId}/thumbnail.jpg`,
        created_at: new Date('2026-01-01T00:00:00Z'),
      });

      const result = await service.findOneForViewer(videoId, undefined);

      expect(result.status).toBe(VideoStatus.READY);
      expect(result.thumbnail_url).toBe('http://presigned/thumb');
      expect(channelsService.findByUserId).not.toHaveBeenCalled();
    });

    it('should throw VideoNotFoundException for a non-ready video requested without auth', async () => {
      (videoRepository.findOneBy as jest.Mock).mockResolvedValue({
        id: videoId,
        status: VideoStatus.DRAFT,
        channel_id: channelId,
      });

      await expect(
        service.findOneForViewer(videoId, undefined),
      ).rejects.toThrow(VideoNotFoundException);
    });

    it('should throw VideoNotFoundException for a non-ready video requested by a non-owner', async () => {
      (videoRepository.findOneBy as jest.Mock).mockResolvedValue({
        id: videoId,
        status: VideoStatus.PROCESSING,
        channel_id: channelId,
      });
      (channelsService.findByUserId as jest.Mock).mockResolvedValue({
        id: 'some-other-channel',
      });

      await expect(
        service.findOneForViewer(videoId, 'other-user'),
      ).rejects.toThrow(VideoNotFoundException);
    });

    it('should return the video for a non-ready status when requested by its owner', async () => {
      (videoRepository.findOneBy as jest.Mock).mockResolvedValue({
        id: videoId,
        status: VideoStatus.PROCESSING,
        channel_id: channelId,
        duration_seconds: null,
        thumbnail_key: null,
        created_at: new Date('2026-01-01T00:00:00Z'),
      });
      (channelsService.findByUserId as jest.Mock).mockResolvedValue({
        id: channelId,
      });

      const result = await service.findOneForViewer(videoId, userId);

      expect(result.status).toBe(VideoStatus.PROCESSING);
      expect(result.thumbnail_url).toBeNull();
    });
  });
});
