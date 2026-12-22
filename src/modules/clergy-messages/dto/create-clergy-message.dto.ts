import { ClergyMessageAudience } from '@prisma/client';
import { IsEnum, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

export class CreateClergyMessageDto {
  @IsString()
  @IsNotEmpty({ message: 'Título é obrigatório' })
  @MaxLength(160, { message: 'O título pode ter no máximo 160 caracteres' })
  title: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000, { message: 'A mensagem pode ter no máximo 5.000 caracteres' })
  body?: string;

  /** Só https (validado no service): o painel abre o link e o app chama Linking.openURL */
  @IsOptional()
  @IsString()
  @MaxLength(2000, { message: 'Link do vídeo muito longo' })
  videoUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80, { message: 'A assinatura pode ter no máximo 80 caracteres' })
  senderTitle?: string;

  @IsEnum(ClergyMessageAudience, { message: 'Escolha para quem é a mensagem' })
  audience: ClergyMessageAudience;

  @IsOptional()
  @IsString()
  dioceseId?: string;

  @IsOptional()
  @IsString()
  parishId?: string;

  @IsOptional()
  @IsString()
  communityId?: string;

  @IsOptional()
  @IsString()
  communityPastoralId?: string;

  @IsOptional()
  @IsString()
  memberId?: string;
}
