import { DataSource, Repository } from 'typeorm';
import { User } from '../../users/entities/user.entity';
import { Channel } from '../../channels/entities/channel.entity';
import { Video } from './video.entity';

describe('Video entity (integration)', () => {
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let channelId: string;

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST ?? 'localhost',
      port: Number(process.env.DB_PORT ?? 5432),
      username: process.env.DB_USERNAME ?? 'streamtube',
      password: process.env.DB_PASSWORD ?? 'streamtube',
      database: process.env.DB_DATABASE ?? 'streamtube',
      entities: [User, Channel, Video],
      synchronize: true,
    });
    await dataSource.initialize();
    videoRepository = dataSource.getRepository(Video);
  });

  afterAll(async () => {
    await dataSource.destroy();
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
    channelId = channel.id;
  });

  it('should default status to draft when not provided', async () => {
    const video = videoRepository.create({
      channel_id: channelId,
      original_key: `${channelId}/original.mp4`,
      original_filename: 'clip.mp4',
      mime_type: 'video/mp4',
      file_size_bytes: '1024',
    });
    const saved = await videoRepository.save(video);

    expect(saved.status).toBe('draft');
    expect(saved.id).toBeDefined();
    expect(saved.created_at).toBeInstanceOf(Date);
    expect(saved.updated_at).toBeInstanceOf(Date);
  });

  it('should reject a video whose channel_id does not reference an existing channel', async () => {
    const video = videoRepository.create({
      channel_id: '00000000-0000-0000-0000-000000000000',
      original_key: 'nonexistent/original.mp4',
      original_filename: 'clip.mp4',
      mime_type: 'video/mp4',
      file_size_bytes: '1024',
    });

    await expect(videoRepository.save(video)).rejects.toThrow();
  });
});
