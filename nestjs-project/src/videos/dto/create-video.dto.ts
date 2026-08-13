import { IsInt, IsPositive, IsString } from 'class-validator';

export class CreateVideoDto {
  @IsString()
  original_filename: string;

  @IsString()
  mime_type: string;

  @IsInt()
  @IsPositive()
  file_size_bytes: number;
}
