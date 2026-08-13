import { Test, TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import storageConfig from '../config/storage.config';
import { StorageModule } from './storage.module';
import { StorageService } from './storage.service';

describe('StorageService (integration)', () => {
  let service: StorageService;
  let module: TestingModule;

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ load: [storageConfig], isGlobal: true }),
        StorageModule,
      ],
    }).compile();

    service = module.get(StorageService);
  });

  afterAll(async () => {
    await module.close();
  });

  it('should create a multipart upload and return a valid UploadId', async () => {
    const uploadId = await service.createMultipartUpload(
      'test/create-multipart.mp4',
      'video/mp4',
    );

    expect(typeof uploadId).toBe('string');
    expect(uploadId.length).toBeGreaterThan(0);
  });

  it('should return one presigned URL per requested part', async () => {
    const uploadId = await service.createMultipartUpload(
      'test/presigned-parts.mp4',
      'video/mp4',
    );

    const parts = await service.getPresignedPartUrls(
      'test/presigned-parts.mp4',
      uploadId,
      3,
    );

    expect(parts).toHaveLength(3);
    expect(parts.map((p) => p.part_number)).toEqual([1, 2, 3]);
    for (const part of parts) {
      expect(part.url).toMatch(/^http/);
    }
  });

  it('should return a presigned GET URL for an existing key', async () => {
    const key = 'test/presigned-get.txt';
    await service.putObject(key, Buffer.from('hello'), 'text/plain');

    const url = await service.getPresignedGetUrl(key);

    expect(url).toMatch(/^http/);
    const response = await fetch(url);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('hello');
  });
});
