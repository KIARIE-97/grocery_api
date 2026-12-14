import { ArrayMaxSize, IsArray, IsIn, IsNotEmpty, IsOptional, IsString, MaxLength, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';

export class GeminiChatMessageDto {
  @IsIn(['user', 'assistant'])
  role: 'user' | 'assistant';

  @IsString()
  @MaxLength(2000)
  message: string;
}

export class GenerateGeminiDto {
  @IsString()
  @IsNotEmpty({ message: 'Prompt must not be empty' })
  @MaxLength(1000)
  prompt: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(8)
  @ValidateNested({ each: true })
  @Type(() => GeminiChatMessageDto)
  history?: GeminiChatMessageDto[];
}

export class GeminiResponseDto {
  text: string;
  products?: {
    id: number;
    name: string;
    imageUrl: string;
    price: number;
    size?: string;
    storeId?: number;
  }[];
}
