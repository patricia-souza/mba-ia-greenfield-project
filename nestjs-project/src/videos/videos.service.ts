import { extname } from 'node:path';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { InjectQueue } from '@nestjs/bullmq';
import { Repository } from 'typeorm';
import type { Queue } from 'bullmq';
import {
  FileTooLargeException,
  UploadAlreadyCompletedException,
  VideoNotFoundException,
} from '../common/exceptions/domain.exception';
import { ChannelsService } from '../channels/channels.service';
import { StorageService, type PresignedPart } from '../storage/storage.service';
import { VIDEO_PROCESSING_QUEUE } from '../queue/queue.constants';
import { Video, VideoStatus } from './entities/video.entity';
import { CreateVideoDto } from './dto/create-video.dto';
import { CompleteUploadDto } from './dto/complete-upload.dto';
import {
  MAX_FILE_SIZE_BYTES,
  UPLOAD_PART_SIZE_BYTES,
} from './videos.constants';

export interface InitiateUploadResult {
  id: string;
  status: VideoStatus;
  upload_id: string;
  parts: PresignedPart[];
}

export interface VideoView {
  id: string;
  status: VideoStatus;
  duration_seconds: number | null;
  thumbnail_url: string | null;
  created_at: Date;
}

@Injectable()
export class VideosService {
  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly channelsService: ChannelsService,
    private readonly storageService: StorageService,
    @InjectQueue(VIDEO_PROCESSING_QUEUE)
    private readonly videoProcessingQueue: Queue,
  ) {}

  async initiateUpload(
    userId: string,
    dto: CreateVideoDto,
  ): Promise<InitiateUploadResult> {
    if (dto.file_size_bytes > MAX_FILE_SIZE_BYTES) {
      throw new FileTooLargeException();
    }

    const channel = await this.channelsService.findByUserId(userId);
    if (!channel) {
      throw new Error(`No channel found for user ${userId}`);
    }

    const video = await this.videoRepository.save(
      this.videoRepository.create({
        channel_id: channel.id,
        status: VideoStatus.DRAFT,
        original_filename: dto.original_filename,
        mime_type: dto.mime_type,
        file_size_bytes: String(dto.file_size_bytes),
        original_key: '',
      }),
    );

    const extension = extname(dto.original_filename);
    const key = `${video.id}/original${extension}`;

    const uploadId = await this.storageService.createMultipartUpload(
      key,
      dto.mime_type,
    );
    const partCount = Math.max(
      1,
      Math.ceil(dto.file_size_bytes / UPLOAD_PART_SIZE_BYTES),
    );
    const parts = await this.storageService.getPresignedPartUrls(
      key,
      uploadId,
      partCount,
    );

    video.original_key = key;
    video.storage_upload_id = uploadId;
    await this.videoRepository.save(video);

    return {
      id: video.id,
      status: video.status,
      upload_id: uploadId,
      parts,
    };
  }

  async completeUpload(
    videoId: string,
    userId: string,
    dto: CompleteUploadDto,
  ): Promise<{ id: string; status: VideoStatus }> {
    const channel = await this.channelsService.findByUserId(userId);
    if (!channel) {
      throw new Error(`No channel found for user ${userId}`);
    }

    const video = await this.videoRepository.findOneBy({
      id: videoId,
      channel_id: channel.id,
    });
    if (!video) {
      throw new VideoNotFoundException();
    }

    if (video.status !== VideoStatus.DRAFT) {
      throw new UploadAlreadyCompletedException();
    }

    await this.storageService.completeMultipartUpload(
      video.original_key,
      video.storage_upload_id!,
      dto.parts,
    );

    video.status = VideoStatus.PROCESSING;
    video.storage_upload_id = null;
    await this.videoRepository.save(video);

    await this.videoProcessingQueue.add('process', { videoId: video.id });

    return { id: video.id, status: video.status };
  }

  async findOneForViewer(
    videoId: string,
    userId: string | undefined,
  ): Promise<VideoView> {
    const video = await this.getViewableVideo(videoId, userId);

    const thumbnail_url =
      video.status === VideoStatus.READY && video.thumbnail_key
        ? await this.storageService.getPresignedGetUrl(video.thumbnail_key)
        : null;

    return {
      id: video.id,
      status: video.status,
      duration_seconds: video.duration_seconds,
      thumbnail_url,
      created_at: video.created_at,
    };
  }

  async getRedirectUrl(
    videoId: string,
    userId: string | undefined,
    options?: { attachment?: boolean },
  ): Promise<string> {
    const video = await this.getViewableVideo(videoId, userId);

    return this.storageService.getPresignedGetUrl(video.original_key, {
      responseContentDisposition: options?.attachment
        ? 'attachment'
        : undefined,
    });
  }

  // Same exception in both denial branches (not-found vs not-owner) so existence is never revealed, per phase-03-videos/TD-08
  private async getViewableVideo(
    videoId: string,
    userId: string | undefined,
  ): Promise<Video> {
    const video = await this.videoRepository.findOneBy({ id: videoId });
    if (!video) {
      throw new VideoNotFoundException();
    }

    if (video.status !== VideoStatus.READY) {
      const channel = userId
        ? await this.channelsService.findByUserId(userId)
        : null;
      if (!channel || channel.id !== video.channel_id) {
        throw new VideoNotFoundException();
      }
    }

    return video;
  }
}
