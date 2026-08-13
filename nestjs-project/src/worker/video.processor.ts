import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type { Job } from 'bullmq';
import ffmpeg from 'fluent-ffmpeg';
import { StorageService } from '../storage/storage.service';
import { VIDEO_PROCESSING_QUEUE } from '../queue/queue.constants';
import { Video, VideoStatus } from '../videos/entities/video.entity';

interface VideoProcessJobData {
  videoId: string;
}

const THUMBNAIL_FILENAME = 'thumbnail.jpg';

@Processor(VIDEO_PROCESSING_QUEUE)
export class VideoProcessor extends WorkerHost {
  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly storageService: StorageService,
  ) {
    super();
  }

  async process(job: Job<VideoProcessJobData>): Promise<void> {
    const video = await this.videoRepository.findOneBy({
      id: job.data.videoId,
    });
    if (!video) {
      throw new Error(`Video ${job.data.videoId} not found`);
    }

    const tmpDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'video-processing-'),
    );

    try {
      const originalPath = path.join(tmpDir, path.basename(video.original_key));
      await this.downloadToFile(video.original_key, originalPath);

      const metadata = await this.ffprobe(originalPath);
      const durationSeconds = Math.round(metadata.format.duration ?? 0);

      await this.generateThumbnail(originalPath, tmpDir);

      const thumbnailKey = `${video.id}/thumbnail.jpg`;
      const thumbnailBuffer = await fs.promises.readFile(
        path.join(tmpDir, THUMBNAIL_FILENAME),
      );
      await this.storageService.putObject(
        thumbnailKey,
        thumbnailBuffer,
        'image/jpeg',
      );

      video.status = VideoStatus.READY;
      video.duration_seconds = durationSeconds;
      video.thumbnail_key = thumbnailKey;
      await this.videoRepository.save(video);
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  }

  @OnWorkerEvent('failed')
  async onFailed(job: Job<VideoProcessJobData>, error: Error): Promise<void> {
    const maxAttempts = job.opts.attempts ?? 1;
    if (job.attemptsMade < maxAttempts) {
      return; // more retries remain, per phase-03-videos/TD-07
    }

    await this.videoRepository.update(
      { id: job.data.videoId },
      { status: VideoStatus.FAILED, processing_error: error.message },
    );
  }

  private async downloadToFile(key: string, destPath: string): Promise<void> {
    const url = await this.storageService.getPresignedGetUrl(key);
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(
        `Failed to download original file for key ${key}: HTTP ${response.status}`,
      );
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    await fs.promises.writeFile(destPath, buffer);
  }

  private ffprobe(filePath: string): Promise<ffmpeg.FfprobeData> {
    return new Promise((resolve, reject) => {
      ffmpeg.ffprobe(filePath, (err: unknown, data) => {
        if (err)
          reject(err instanceof Error ? err : new Error('ffprobe failed'));
        else resolve(data);
      });
    });
  }

  private generateThumbnail(filePath: string, folder: string): Promise<void> {
    return new Promise((resolve, reject) => {
      ffmpeg(filePath)
        .on('end', () => resolve())
        .on('error', (err: Error) => reject(err))
        .screenshots({
          count: 1,
          folder,
          filename: THUMBNAIL_FILENAME,
        });
    });
  }
}
