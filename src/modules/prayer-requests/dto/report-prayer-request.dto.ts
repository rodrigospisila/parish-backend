import { IsOptional, IsString, MaxLength } from 'class-validator';

/** Denúncia de um pedido do mural (motivo opcional, texto livre curto). */
export class ReportPrayerRequestDto {
  @IsOptional()
  @IsString()
  @MaxLength(500, { message: 'O motivo pode ter no máximo 500 caracteres' })
  reason?: string;
}
