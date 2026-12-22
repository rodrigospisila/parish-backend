import { IsOptional, IsString, MaxLength } from 'class-validator';

export class RejectPrayerRequestDto {
  /** Motivo curto, enviado só no aviso ao autor (não fica no pedido) */
  @IsOptional()
  @IsString()
  @MaxLength(300, { message: 'O motivo pode ter no máximo 300 caracteres' })
  reason?: string;
}
