import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import { ApiErrorEnvelope } from '../common/openapi/api-error-envelope.dto';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { OptionalAuth } from '../auth/decorators/optional-auth.decorator';
import type { JwtPayload } from '../auth/auth.types';
import { CreateVideoDto } from './dto/create-video.dto';
import { CompleteUploadDto } from './dto/complete-upload.dto';
import {
  VideosService,
  type InitiateUploadResult,
  type VideoView,
} from './videos.service';
import type { VideoStatus } from './entities/video.entity';

@ApiTags('videos')
@Controller('videos')
export class VideosController {
  constructor(private readonly videosService: VideosService) {}

  @Post()
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Initiate a video upload',
    description:
      'Pre-registers the video as a draft and initiates a presigned S3 multipart upload.',
  })
  @ApiResponse({
    status: 201,
    description: 'Upload initiated',
    schema: {
      properties: {
        id: { type: 'string', format: 'uuid' },
        status: { type: 'string', example: 'draft' },
        upload_id: { type: 'string' },
        parts: {
          type: 'array',
          items: {
            properties: {
              part_number: { type: 'number' },
              url: { type: 'string' },
            },
          },
        },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed, or file exceeds the 10GB limit',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async create(
    @Body() dto: CreateVideoDto,
    @CurrentUser() user: JwtPayload,
  ): Promise<InitiateUploadResult> {
    return this.videosService.initiateUpload(user.sub, dto);
  }

  @Post(':id/complete-upload')
  @HttpCode(200)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Complete a video upload',
    description:
      'Completes the S3 multipart upload and enqueues the video for background processing.',
  })
  @ApiResponse({
    status: 200,
    description: 'Upload completed, video queued for processing',
    schema: {
      properties: {
        id: { type: 'string', format: 'uuid' },
        status: { type: 'string', example: 'processing' },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found (or the caller is not its owner)',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Upload already completed for this video',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async completeUpload(
    @Param('id') id: string,
    @Body() dto: CompleteUploadDto,
    @CurrentUser() user: JwtPayload,
  ): Promise<{ id: string; status: VideoStatus }> {
    return this.videosService.completeUpload(id, user.sub, dto);
  }

  @Get(':id')
  @OptionalAuth()
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Get video status and metadata',
    description:
      "Public when the video is ready; otherwise visible only to the video's owner. Bearer token is optional — pass it to view a non-ready video you own.",
  })
  @ApiResponse({
    status: 200,
    description: 'Video status/metadata',
    schema: {
      properties: {
        id: { type: 'string', format: 'uuid' },
        status: { type: 'string', example: 'ready' },
        duration_seconds: { type: 'number', nullable: true },
        thumbnail_url: { type: 'string', nullable: true },
        created_at: { type: 'string', format: 'date-time' },
      },
    },
  })
  @ApiResponse({
    status: 404,
    description:
      'Video not found, or not ready and the caller is not its owner',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async findOne(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload | undefined,
  ): Promise<VideoView> {
    return this.videosService.findOneForViewer(id, user?.sub);
  }

  @Get(':id/stream')
  @OptionalAuth()
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Stream a video',
    description:
      'Redirects to a presigned storage URL for playback. Same authorization rule as GET /videos/:id.',
  })
  @ApiResponse({ status: 302, description: 'Redirect to a presigned GET URL' })
  @ApiResponse({
    status: 404,
    description:
      'Video not found, or not ready and the caller is not its owner',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async stream(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const url = await this.videosService.getRedirectUrl(id, user?.sub);
    res.redirect(302, url);
  }

  @Get(':id/download')
  @OptionalAuth()
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Download a video',
    description:
      'Redirects to a presigned storage URL with an attachment disposition. Same authorization rule as GET /videos/:id.',
  })
  @ApiResponse({ status: 302, description: 'Redirect to a presigned GET URL' })
  @ApiResponse({
    status: 404,
    description:
      'Video not found, or not ready and the caller is not its owner',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async download(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const url = await this.videosService.getRedirectUrl(id, user?.sub, {
      attachment: true,
    });
    res.redirect(302, url);
  }
}
