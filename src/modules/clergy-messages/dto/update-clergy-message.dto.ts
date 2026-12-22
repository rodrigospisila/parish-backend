import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

/** Correção da mensagem publicada: o alcance (audiência e alvo) não muda. Vazio/null limpa o campo opcional. */
export class UpdateClergyMessageDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty({ message: 'Título é obrigatório' })
  @MaxLength(160, { message: 'O título pode ter no máximo 160 caracteres' })
  title?: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000, { message: 'A mensagem pode ter no máximo 5.000 caracteres' })
  body?: string | null;

  /** Só https (validado no service) */
  @IsOptional()
  @IsString()
  @MaxLength(2000, { message: 'Link do vídeo muito longo' })
  videoUrl?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(80, { message: 'A assinatura pode ter no máximo 80 caracteres' })
  senderTitle?: string | null;
}
